import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { test as baseTest, TestInfo } from "@playwright/test";
import { today } from "@/lib/time";
import { createTestDb } from "../../db/helpers";

// AI를 쓰는 화면 시험이 함께 쓰는 도구(이슈 #151).
// 학교 전체 AI 스위치(ai_global)와 이번 달 남은 수업일은 DB 하나를 모든 시험이 나눠 쓰는 값이다. 한쪽이 스위치를 끄거나 휴업일을 더하는 동안 다른 워커의 AI 시험이 돌면 서로 깨뜨리므로,
// 이 값에 기대거나 바꾸는 시험은 파일 잠금 하나(워커·프로젝트 공통)를 잡고 돈다.
// - 잠금에는 주인(워커·시험 고유 id)과 만료 시각(그 시험의 제한 시간 + 여유)을 적고, 풀 때는 내 것일 때만 지운다. 죽은 워커가 남긴 잠금은 만료 시각이 지나면 버린다.
// - 기다리는 시간에는 상한(WAIT_MAX_MS)이 있고, 기다린 만큼 시험 제한 시간을 늘린다(기다림이 시험 본 시간을 깎지 않는다).
// - 잠금을 잡은 직후 공유 상태(ai_global·이 spec들이 더한 휴업일)를 처음 상태로 되돌린다. 앞 시험이 중간에 죽어도 다음 시험은 깨끗한 상태에서 시작한다.

const LOCK_DIR = join(tmpdir(), `classroom-e2e-ai-global-${process.env.E2E_DB_PORT ?? "local"}`);
const OWNER_FILE = join(LOCK_DIR, "owner");
const WAIT_MAX_MS = 10 * 60_000;
const STALE_MARGIN_MS = 30_000;
const POLL_MS = 250;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 시험이 더하는 휴업일 이름의 머리말. 잠금 직후·직전에 이 머리말의 휴업일을 지운다. */
export const TEST_CLOSURE_PREFIX = "시험휴업";

type Owner = { id: string; expiresAt: number };

async function readOwner(): Promise<Owner | null> {
  try {
    return JSON.parse(await readFile(OWNER_FILE, "utf8")) as Owner;
  } catch {
    return null;
  }
}

// 만료된(또는 주인 표시가 끝내 안 생긴) 잠금을 버린다. 옮긴 뒤 지워서, 그 사이 새로 잡힌 잠금을 지우지 않는다.
async function dropIfStale(): Promise<void> {
  const owner = await readOwner();
  const lockAge = await stat(LOCK_DIR).then((s) => Date.now() - s.mtimeMs, () => null);
  if (lockAge === null) return;
  const stale = owner ? Date.now() > owner.expiresAt : lockAge > 10_000;
  if (!stale) return;
  const trash = `${LOCK_DIR}.stale-${process.pid}-${Date.now()}`;
  await rename(LOCK_DIR, trash).then(() => rm(trash, { recursive: true, force: true }), () => undefined);
}

async function acquire(id: string, holdMs: number): Promise<void> {
  const deadline = Date.now() + WAIT_MAX_MS;
  for (;;) {
    try {
      await mkdir(LOCK_DIR);
      await writeFile(OWNER_FILE, JSON.stringify({ id, expiresAt: Date.now() + holdMs + STALE_MARGIN_MS } satisfies Owner));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (Date.now() > deadline) throw new Error(`AI 전역 잠금을 ${WAIT_MAX_MS / 60_000}분 안에 잡지 못했습니다(${LOCK_DIR}).`);
    await dropIfStale();
    await sleep(POLL_MS);
  }
}

async function release(id: string): Promise<void> {
  if ((await readOwner())?.id === id) await rm(LOCK_DIR, { recursive: true, force: true });
}

/** 공유 상태를 처음 모습으로: 학교 전체 AI 켜짐·예산 차단 없음, 시험이 더한 휴업일 없음. */
async function resetSharedState(): Promise<void> {
  const db = createTestDb();
  try {
    await db.aiGlobal.upsert({ where: { id: 1 }, create: { id: 1, enabled: true }, update: { enabled: true, budgetStoppedMonth: null } });
    await db.schoolClosure.deleteMany({ where: { title: { startsWith: TEST_CLOSURE_PREFIX } } });
  } finally {
    await db.$disconnect();
  }
}

const lockId = (info: TestInfo) => `w${info.workerIndex}-${info.testId}-r${info.retry}`;

/** 이 파일의 모든 시험을 AI 전역 잠금 안에서 돌린다(시험마다 잡고 푼다). 파일 맨 위에서 한 번 부른다. */
export function exclusiveAiGlobal(test: typeof baseTest): void {
  test.beforeEach(async ({}, info) => {
    const hold = info.timeout;
    const started = Date.now();
    info.setTimeout(hold + WAIT_MAX_MS); // 기다리는 동안 시험 제한에 걸리지 않게 먼저 늘리고, 잡은 뒤 기다린 만큼만 남긴다
    await acquire(lockId(info), hold);
    info.setTimeout(hold + (Date.now() - started));
    await resetSharedState();
  });
  test.afterEach(async ({}, info) => {
    await resetSharedState().catch(() => undefined); // 실패한 시험이 남긴 상태가 다른 spec으로 새지 않게(다음 시험도 시작할 때 다시 되돌린다)
    await release(lockId(info));
  });
}

/** 오늘(KST)이 속한 학년도의 연도(3월 2일 시작). 일일 AI 상한이 이 학년도의 남은 수업일에 달려 있어 AI 시험은 이 학년도가 있어야 한다. */
export function currentSchoolYear(): number {
  const date = today();
  return Number(date.slice(0, 4)) - (date < `${date.slice(0, 4)}-03-02` ? 1 : 0);
}

/** 가짜 Anthropic 서버(tests/e2e/support/fake-anthropic.ts)가 받은 요청 본문들(오래된 것부터). */
export async function fakeAnthropicRequests(): Promise<{ system?: { type: string; text: string }[]; messages?: { role: string; content: string }[] }[]> {
  const port = process.env.E2E_FAKE_ANTHROPIC_PORT;
  if (!port) throw new Error("E2E_FAKE_ANTHROPIC_PORT가 없습니다. pnpm e2e(scripts/e2e.ts)로 실행하세요.");
  return (await fetch(`http://127.0.0.1:${port}/requests`)).json();
}
