import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { seoulInstant, today } from "@/lib/time";
import { getBudgetSnapshot, readAiLimits, type BudgetSnapshot } from "./budget";
import { estimateRequestCostUsd } from "./pricing";
import { AI_BLOCKED_TEXT, type AiBlocked } from "./constants";
import { buildMessages, buildSystem } from "./prompt";

// 호출 전 한도 검사와 예약(ADR 0024 3절, 절대 규칙 6): 학생 일일 한도(기본 30회, ADR 0039) → 일일 전체 상한.
// 검사만 하고 기록은 스트림이 끝난 뒤라 동시 요청이 한도를 넘을 수 있으므로, 통과한 호출은 "예약"을 잡고 응답 뒤(성공이든 실패든) 풀어 실제 비용으로 정산한다(정산은 service.ts의 기록).
// 예약은 서버 프로세스 메모리에 둔다(스키마 없이). 앱 서버는 한 프로세스다(Docker Compose 한 컨테이너). 검사~예약은 프로세스 안에서 한 줄로 세운다.
// 서버가 죽으면 예약은 함께 사라지고(기록되지 않은 호출은 한도를 먹지 않는다), 풀지 못한 예약은 만료 시각이 지나면 다음 검사가 버린다.

/** 예약 수명. 호출 마감(60초, client.ts)과 기록 시간을 넘긴다. */
export const RESERVATION_TTL_MS = 120_000;

export type AiLimitContext = { studentId: string; courseId: string; now: Date; estimatedCostUsd: number };
/** 한도를 넘으면 HttpError(429)를 던진다. 통과하면 예약을 돌려주고, 호출한 쪽은 반드시 release()한다. */
export type AiLimitCheck = (context: AiLimitContext) => Promise<AiReservation>;
export type AiReservation = { release: () => void };

type Held = { studentId: string; costUsd: number; expiresAt: number };

// Next가 라우트마다 모듈을 따로 번들해도 같은 목록을 보도록 globalThis에 둔다.
const globalState = globalThis as unknown as { aiReservations?: { held: Map<string, Held>; tail: Promise<unknown> } };
const state = (globalState.aiReservations ??= { held: new Map(), tail: Promise.resolve() });

/** 한 번에 하나씩 실행한다(검사와 예약 사이에 다른 요청이 끼어들지 못하게). 앞 작업이 실패해도 다음은 돈다. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = state.tail.then(task, task);
  state.tail = run.catch(() => undefined);
  return run;
}

/** 예약 만료는 프로세스 안 경과 시간으로 잰다(서버 now()와 비교하지 않는다). */
const clock = () => Date.now();

/** 만료된 것을 버리고 진행 중인 예약을 돌려준다. */
function heldNow(): Held[] {
  const at = clock();
  for (const [id, held] of state.held) if (held.expiresAt <= at) state.held.delete(id);
  return [...state.held.values()];
}

/** 학생 한도에 드는 질문 수: 기록된 오늘 질문(KST 0시 이후, role=user) + 진행 중인 예약. 메시지가 없는 실패 호출은 세지 않는다. */
async function studentUsed(studentId: string, now: Date): Promise<number> {
  const held = heldNow().filter((h) => h.studentId === studentId).length;
  return held + (await db.aiMessage.count({ where: { studentId, role: "user", createdAt: { gte: seoulInstant(today(now), 0) } } }));
}

const reservedCost = () => heldNow().reduce((sum, held) => sum + held.costUsd, 0);

export const reserveAiCall: AiLimitCheck = ({ studentId, now, estimatedCostUsd }) =>
  serialized(async () => {
    const limit = (await readAiLimits()).effective.studentDailyLimit;
    if ((await studentUsed(studentId, now)) >= limit) throw new HttpError(429, `오늘 이 과목에서 AI에게 질문할 수 있는 횟수(${limit}회)를 모두 썼습니다. 내일 다시 질문해 주세요.`, "ai_student_limit");

    // 오늘 쓴 금액 + 진행 중인 호출의 최악 비용 + 이 호출의 최악 비용이 오늘 상한을 넘으면 거부한다.
    // 예약(과 횟수의 예약분)은 DB를 읽기 전에 읽는다: 조회 중에 기록되고 풀린 호출이 양쪽에서 빠지지 않게(겹쳐 세는 쪽은 괜찮다).
    const reserved = reservedCost();
    const blocked = blockedBy(await getBudgetSnapshot(now), reserved, estimatedCostUsd);
    if (blocked) throw new HttpError(429, AI_BLOCKED_TEXT[blocked], "ai_daily_cap");

    const id = randomUUID();
    state.held.set(id, { studentId, costUsd: estimatedCostUsd, expiresAt: clock() + RESERVATION_TTL_MS });
    return { release: () => void state.held.delete(id) };
  });

/** 학생 화면에 보이는 값(이슈 270). 금액은 싣지 않는다. */
export type AiQuota = { remaining: number; blocked: AiBlocked | null; resetInMs: number };

function blockedBy(snapshot: BudgetSnapshot, reservedUsd: number, costUsd: number): AiBlocked | null {
  if (snapshot.budgetStoppedMonth === snapshot.month) return "monthly_budget";
  if (snapshot.remainingSchoolDays === 0) return "no_school_days";
  if (snapshot.todayCapUsd <= 0) return "monthly_budget";
  return snapshot.todaySpentUsd + reservedUsd + costUsd > snapshot.todayCapUsd ? "daily_cap" : null;
}

/** 다음 질문이 판정받는 것과 같은 값으로 남은 횟수와 막힌 까닭을 알린다. 하루 상한은 이 강좌에서 가장 작은 질문(지침 + 빈 질문)으로 본다. */
export async function getAiQuota(student: { studentId: string; courseId: string }, now: Date): Promise<AiQuota> {
  const settings = await db.aiSettings.findUnique({ where: { courseId: student.courseId }, select: { extraPrompt: true } });
  const smallest = { system: buildSystem(settings?.extraPrompt ?? ""), messages: buildMessages([], { problemMd: null, work: null, question: "" }) };
  const reserved = reservedCost(); // 조회 전에 읽는다(reserveAiCall과 같은 까닭)
  const [used, snapshot, { effective }] = await Promise.all([studentUsed(student.studentId, now), getBudgetSnapshot(now), readAiLimits()]);
  return {
    remaining: Math.max(0, effective.studentDailyLimit - used),
    blocked: blockedBy(snapshot, reserved, estimateRequestCostUsd(smallest)),
    resetInMs: seoulInstant(today(now), 86_400).getTime() - now.getTime(),
  };
}
