import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { test as baseTest, TestInfo } from "@playwright/test";

// 워커·프로젝트가 나눠 쓰는 공유 상태(AI 전역 설정, 프로젝트별 시험 시계)를 파일 잠금 하나로 지키는 도구.
// - 잠금에는 주인(워커·시험 고유 id)과 만료 시각(그 시험의 제한 시간 + 여유)을 적고, 풀 때는 내 것일 때만 지운다. 죽은 워커가 남긴 잠금은 만료 시각이 지나면 버린다.
// - 기다리는 순서는 온 순서다(#283). 죽은 워커의 순번은 DEAD_TICKET_MS 뒤에 치운다.
// - 기다리는 시간에는 상한(WAIT_MAX_MS)이 있고, 기다린 만큼 시험 제한 시간을 늘린다(기다림이 시험 본 시간을 깎지 않는다).

export const WAIT_MAX_MS = 10 * 60_000;
const STALE_MARGIN_MS = 30_000;
const POLL_MS = 250;
// 대기자는 순번 파일을 POLL_MS마다 다시 쓴다. 이만큼 안 쓰였으면 죽은 워커의 것이다.
const DEAD_TICKET_MS = 10_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Owner = { id: string; expiresAt: number };

export type FileLock = { acquire: (id: string, holdMs: number) => Promise<void>; release: (id: string) => Promise<void>; owns: (id: string) => boolean; dir: string };

export function createFileLock(lockDir: string, label: string): FileLock {
  const ownerFile = join(lockDir, "owner");

  async function readOwner(): Promise<Owner | null> {
    try {
      return JSON.parse(await readFile(ownerFile, "utf8")) as Owner;
    } catch {
      return null;
    }
  }

  const ageOf = (path: string): Promise<number | null> => stat(path).then((s) => Date.now() - s.mtimeMs, () => null);

  async function isStale(): Promise<boolean> {
    const owner = await readOwner();
    const lockAge = await ageOf(lockDir);
    if (lockAge === null) return false;
    return owner ? Date.now() > owner.expiresAt : lockAge > 10_000;
  }

  // 만료된(또는 주인 표시가 끝내 안 생긴) 잠금을 버린다. 판단과 옮기기 사이에 다른 대기자가 먼저 버리고 새로 잡을 수 있으므로,
  // 버리는 일은 표시 폴더를 만든 한 명만 하고 그 안에서 다시 판단한다. 옮긴 뒤 지워서, 그 사이 새로 잡힌 잠금을 지우지 않는다.
  async function dropIfStale(): Promise<void> {
    if (!(await isStale())) return;
    const breaker = `${lockDir}.breaking`;
    try {
      await mkdir(breaker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (((await ageOf(breaker)) ?? 0) > 10_000) await rmdir(breaker).catch(() => undefined); // 버리던 워커가 죽어 남긴 표시
      return;
    }
    try {
      if (!(await isStale())) return;
      const trash = `${lockDir}.stale-${process.pid}-${Date.now()}`;
      await rename(lockDir, trash).then(() => rm(trash, { recursive: true, force: true }), () => undefined);
    } finally {
      await rmdir(breaker).catch(() => undefined);
    }
  }

  // 동기다: 시험 코드가 공유 상태를 바꾸기 직전에 그 자리에서 확인한다(clock.ts).
  const owns = (id: string) => {
    try {
      return (JSON.parse(readFileSync(ownerFile, "utf8")) as Owner).id === id;
    } catch {
      return false;
    }
  };

  // 순번 파일 이름은 온 시각 순이다(같은 시각이면 pid·호출 순). 맨 앞 대기자만 잠금을 시도한다.
  const queueDir = `${lockDir}.queue`;
  let arrivals = 0;
  const newTicket = () => `${String(Date.now()).padStart(13, "0")}-${process.pid}-${String(arrivals++).padStart(6, "0")}`;

  // 내 순번을 다시 써서 살아 있음을 알리고, 앞에 살아 있는 대기자가 없는지 본다.
  async function isMyTurn(ticket: string): Promise<boolean> {
    await mkdir(queueDir, { recursive: true });
    await writeFile(join(queueDir, ticket), "");
    for (const ahead of (await readdir(queueDir)).sort()) {
      if (ahead >= ticket) break;
      const age = await ageOf(join(queueDir, ahead));
      if (age === null) continue;
      if (age <= DEAD_TICKET_MS) return false;
      await rm(join(queueDir, ahead), { force: true });
    }
    return true;
  }

  return {
    dir: lockDir,
    owns,
    async acquire(id, holdMs) {
      const ticket = newTicket();
      const deadline = Date.now() + WAIT_MAX_MS;
      try {
        for (;;) {
          if (await isMyTurn(ticket)) {
            try {
              await mkdir(lockDir);
              await writeFile(ownerFile, JSON.stringify({ id, expiresAt: Date.now() + holdMs + STALE_MARGIN_MS } satisfies Owner));
              return;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
          }
          if (Date.now() > deadline) throw new Error(`${label} 잠금을 ${WAIT_MAX_MS / 60_000}분 안에 잡지 못했습니다(${lockDir}).`);
          await dropIfStale();
          await sleep(POLL_MS);
        }
      } finally {
        await rm(join(queueDir, ticket), { force: true });
      }
    },
    async release(id) {
      if (owns(id)) await rm(lockDir, { recursive: true, force: true });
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
    // 잠금을 못 잡았거나(beforeEach 실패) 만료돼 넘어갔으면 공유 상태는 다른 워커의 것이다: 건드리지 않는다.
    if (!lockFor(info).owns(lockId(info))) return;
    await hooks.beforeRelease(info).catch(() => undefined); // 실패한 시험이 남긴 상태가 다른 spec으로 새지 않게(다음 시험도 시작할 때 다시 되돌린다)
    await lockFor(info).release(lockId(info));
  });
}
