import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { test as baseTest } from "@playwright/test";
import { today } from "@/lib/time";

// AI를 쓰는 화면 시험이 함께 쓰는 도구(이슈 #151).
// 학교 전체 AI 스위치(ai_global)와 이번 달 남은 수업일은 DB 하나를 모든 시험이 나눠 쓰는 값이다. 한쪽이 스위치를 끄거나 휴업일을 더하는 동안 다른 워커의 AI 시험이 돌면 서로 깨뜨리므로,
// 이 값에 기대거나 바꾸는 시험은 파일 잠금 하나(워커·프로젝트 공통)를 잡고 돈다. 시험이 끝나면(실패해도) 풀고, 죽은 워커가 남긴 잠금은 3분 뒤 버린다.

const LOCK_DIR = join(tmpdir(), `classroom-e2e-ai-global-${process.env.E2E_DB_PORT ?? "local"}`);
const STALE_MS = 3 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function acquire(): Promise<void> {
  for (;;) {
    try {
      await mkdir(LOCK_DIR);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = await stat(LOCK_DIR).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_MS) await rm(LOCK_DIR, { recursive: true, force: true });
      else await sleep(250);
    }
  }
}

/** 이 파일의 모든 시험을 AI 전역 잠금 안에서 돌린다(시험마다 잡고 푼다). 파일 맨 위에서 한 번 부른다. */
export function exclusiveAiGlobal(test: typeof baseTest): void {
  test.beforeEach(async () => {
    await acquire();
  });
  test.afterEach(async () => {
    await rm(LOCK_DIR, { recursive: true, force: true });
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
