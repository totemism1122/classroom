import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { test as baseTest, TestInfo } from "@playwright/test";

// 워커·프로젝트가 나눠 쓰는 공유 상태(AI 전역 설정, 프로젝트별 시험 시계)를 파일 잠금 하나로 지키는 도구.
// - 잠금에는 주인(워커·시험 고유 id)과 만료 시각(그 시험의 제한 시간 + 여유)을 적고, 풀 때는 내 것일 때만 지운다. 죽은 워커가 남긴 잠금은 만료 시각이 지나면 버린다.
// - 기다리는 시간에는 상한(WAIT_MAX_MS)이 있고, 기다린 만큼 시험 제한 시간을 늘린다(기다림이 시험 본 시간을 깎지 않는다).

export const WAIT_MAX_MS = 10 * 60_000;
const STALE_MARGIN_MS = 30_000;
const POLL_MS = 250;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Owner = { id: string; expiresAt: number };

export type FileLock = { acquire: (id: string, holdMs: number) => Promise<void>; release: (id: string) => Promise<void>; dir: string };

export function createFileLock(lockDir: string, label: string): FileLock {
  const ownerFile = join(lockDir, "owner");

  async function readOwner(): Promise<Owner | null> {
    try {
      return JSON.parse(await readFile(ownerFile, "utf8")) as Owner;
    } catch {
      return null;
    }
  }

  // 만료된(또는 주인 표시가 끝내 안 생긴) 잠금을 버린다. 옮긴 뒤 지워서, 그 사이 새로 잡힌 잠금을 지우지 않는다.
  async function dropIfStale(): Promise<void> {
    const owner = await readOwner();
    const lockAge = await stat(lockDir).then((s) => Date.now() - s.mtimeMs, () => null);
    if (lockAge === null) return;
    const stale = owner ? Date.now() > owner.expiresAt : lockAge > 10_000;
    if (!stale) return;
    const trash = `${lockDir}.stale-${process.pid}-${Date.now()}`;
    await rename(lockDir, trash).then(() => rm(trash, { recursive: true, force: true }), () => undefined);
  }

  return {
    dir: lockDir,
    async acquire(id, holdMs) {
      const deadline = Date.now() + WAIT_MAX_MS;
      for (;;) {
        try {
          await mkdir(lockDir);
          await writeFile(ownerFile, JSON.stringify({ id, expiresAt: Date.now() + holdMs + STALE_MARGIN_MS } satisfies Owner));
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (Date.now() > deadline) throw new Error(`${label} 잠금을 ${WAIT_MAX_MS / 60_000}분 안에 잡지 못했습니다(${lockDir}).`);
        await dropIfStale();
        await sleep(POLL_MS);
      }
    },
    async release(id) {
      if ((await readOwner())?.id === id) await rm(lockDir, { recursive: true, force: true });
    },
  };
}

export const lockId = (info: TestInfo) => `w${info.workerIndex}-${info.testId}-r${info.retry}`;

/**
 * 이 파일의 모든 시험을 잠금 안에서 돈다(시험마다 잡고 푼다). 잠금을 잡은 직후 `afterAcquire`로 공유 상태를 처음 모습으로 되돌리고, 풀기 전에 `beforeRelease`로 한 번 더 되돌린다.
 * 기다리는 동안 시험 제한에 걸리지 않게 먼저 늘리고, 잡은 뒤에는 기다린 만큼만 남긴다.
 */
export function exclusiveWith(test: typeof baseTest, lockFor: (info: TestInfo) => FileLock, hooks: { afterAcquire: (info: TestInfo) => Promise<void>; beforeRelease: (info: TestInfo) => Promise<void> }): void {
  test.beforeEach(async ({}, info) => {
    const hold = info.timeout;
    const started = Date.now();
    info.setTimeout(hold + WAIT_MAX_MS);
    await lockFor(info).acquire(lockId(info), hold);
    info.setTimeout(hold + (Date.now() - started));
    await hooks.afterAcquire(info);
  });
  test.afterEach(async ({}, info) => {
    await hooks.beforeRelease(info).catch(() => undefined); // 실패한 시험이 남긴 상태가 다른 spec으로 새지 않게(다음 시험도 시작할 때 다시 되돌린다)
    await lockFor(info).release(lockId(info));
  });
}
