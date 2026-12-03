import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { seoulInstant, today } from "@/lib/time";
import { getBudgetSnapshot, studentDailyLimit } from "./budget";

// 호출 전 한도 검사와 예약(ADR 0024 3절, 절대 규칙 6): 학생 일일 30회 → 일일 전체 상한.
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

export const reserveAiCall: AiLimitCheck = ({ studentId, now, estimatedCostUsd }) =>
  serialized(async () => {
    const clock = Date.now();
    for (const [id, held] of state.held) if (held.expiresAt <= clock) state.held.delete(id);
    const mine = [...state.held.values()].filter((held) => held.studentId === studentId).length;
    const reservedCost = [...state.held.values()].reduce((sum, held) => sum + held.costUsd, 0);

    // 기록된 오늘 질문(KST 0시 이후, role=user)에 진행 중인 예약을 더한다. 메시지가 없는 실패 호출은 세지 않는다.
    const limit = studentDailyLimit();
    const asked = await db.aiMessage.count({ where: { studentId, role: "user", createdAt: { gte: seoulInstant(today(now), 0) } } });
    if (asked + mine >= limit) throw new HttpError(429, `오늘 AI에게 질문할 수 있는 횟수(${limit}회)를 모두 썼습니다. 내일 다시 질문해 주세요.`, "ai_student_limit");

    // 오늘 쓴 금액 + 진행 중인 호출의 최악 비용 + 이 호출의 최악 비용이 오늘 상한을 넘으면 거부한다.
    const snapshot = await getBudgetSnapshot(now);
    if (snapshot.todaySpentUsd + reservedCost + estimatedCostUsd > snapshot.todayCapUsd) {
      throw new HttpError(429, "오늘 학교 전체 AI 사용량을 모두 썼습니다. 내일 다시 질문해 주세요.", "ai_daily_cap");
    }

    const id = randomUUID();
    state.held.set(id, { studentId, costUsd: estimatedCostUsd, expiresAt: clock + RESERVATION_TTL_MS });
    return { release: () => void state.held.delete(id) };
  });
