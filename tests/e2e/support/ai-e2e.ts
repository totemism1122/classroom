import { tmpdir } from "node:os";
import { join } from "node:path";
import type { test as baseTest } from "@playwright/test";
import { toDateColumn, today } from "@/lib/time";
import { createTestDb } from "../../db/helpers";
import { createFileLock, exclusiveWith } from "./file-lock";

// AI를 쓰는 화면 시험이 함께 쓰는 도구(이슈 #151).
// 학교 전체 AI 스위치(ai_global)와 이번 달 남은 수업일은 DB 하나를 모든 시험이 나눠 쓰는 값이다. 한쪽이 스위치를 끄거나 휴업일을 더하는 동안 다른 워커의 AI 시험이 돌면 서로 깨뜨리므로,
// 이 값에 기대거나 바꾸는 시험은 파일 잠금 하나(워커·프로젝트 공통, file-lock.ts)를 잡고 돈다.
// 잠금을 잡은 직후 공유 상태(ai_global·이 spec들이 더한 휴업일)를 처음 상태로 되돌린다. 앞 시험이 중간에 죽어도 다음 시험은 깨끗한 상태에서 시작한다.

const lock = createFileLock(join(tmpdir(), `classroom-e2e-ai-global-${process.env.E2E_DB_PORT ?? "local"}`), "AI 전역");

/** 시험이 더하는 휴업일 이름의 머리말. 잠금 직후·직전에 이 머리말의 휴업일을 지운다. */
export const TEST_CLOSURE_PREFIX = "시험휴업";

/** 공유 상태를 처음 모습으로: 학교 전체 AI 켜짐·예산 차단 없음·한도는 기본값, 시험이 더한 휴업일 없음, 시계 앱이 남긴 다른 날짜의 일일 사용량 없음. */
async function resetSharedState(): Promise<void> {
  const db = createTestDb();
  try {
    await db.aiGlobal.upsert({ where: { id: 1 }, create: { id: 1, enabled: true }, update: { enabled: true, budgetStoppedMonth: null, budgetWarnedMonth: null, monthlyBudgetUsd: null, studentDailyLimit: null } });
    await db.schoolClosure.deleteMany({ where: { title: { startsWith: TEST_CLOSURE_PREFIX } } });
    // 시계 앱(ADR 0025)이 다른 날짜로 쓴 일일 사용량. AI 잠금 안이라 다른 시험이 쓰는 중인 행이 아니다. 실제 오늘 행은 기본 앱의 것이라 둔다.
    await db.aiUsageDaily.deleteMany({ where: { onDate: { not: toDateColumn(today()) } } });
  } finally {
    await db.$disconnect();
  }
}

/** 이 파일의 모든 시험을 AI 전역 잠금 안에서 돌린다(시험마다 잡고 푼다). 파일 맨 위에서 한 번 부른다. 시험 시계 잠금(exclusiveClock)과 함께 쓸 때는 시계 잠금을 먼저 부른다. */
export function exclusiveAiGlobal(test: typeof baseTest): void {
  exclusiveWith(test, () => lock, { afterAcquire: resetSharedState, beforeRelease: resetSharedState });
}

/** 날짜(기본: 실제 오늘, KST)가 속한 학년도의 연도(3월 2일 시작). 일일 AI 상한이 이 학년도의 남은 수업일에 달려 있어 AI 시험은 이 학년도가 있어야 한다. */
export function currentSchoolYear(date: string = today()): number {
  return Number(date.slice(0, 4)) - (date < `${date.slice(0, 4)}-03-02` ? 1 : 0);
}

/** 가짜 Anthropic 서버(tests/e2e/support/fake-anthropic.ts)가 받은 요청 본문들(오래된 것부터). */
export async function fakeAnthropicRequests(): Promise<{ system?: { type: string; text: string }[]; messages?: { role: string; content: string }[] }[]> {
  const port = process.env.E2E_FAKE_ANTHROPIC_PORT;
  if (!port) throw new Error("E2E_FAKE_ANTHROPIC_PORT가 없습니다. pnpm e2e(scripts/e2e.ts)로 실행하세요.");
  return (await fetch(`http://127.0.0.1:${port}/requests`)).json();
}
