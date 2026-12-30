import { AI_BUDGET_CEILING_USD } from "./constants";
import { addDays, weekdayOfDate } from "@/lib/time";

// 일일 전체 상한의 순수 계산(ADR 0024 3·4절). DB를 읽지 않는다: 호출하는 쪽(budget.ts)이 표에서 읽은 날짜·금액을 넣는다.
// 날짜는 모두 KST 달력 날짜 YYYY-MM-DD다.

export type ClosureRange = { startsOn: string; endsOn: string };

/** 그 날짜가 속한 달의 마지막 날 */
export function lastDayOfMonth(date: string): string {
  const [year, month] = date.split("-").map(Number);
  const nextMonthFirst = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
  return addDays(nextMonthFirst, -1);
}

/**
 * 이번 달 남은 수업일: 오늘(KST)부터 이번 달 말일(학년도 종료일이 더 빠르면 그날)까지의 월~금에서 휴업일을 뺀 수. 오늘이 수업일이면 오늘을 포함한다.
 * 오늘이 학년도 밖이면 0이다(속한 학년도가 없는 경우도 호출한 쪽이 0으로 처리한다).
 */
export function remainingSchoolDays(input: { today: string; yearStart: string; yearEnd: string; closures: ClosureRange[] }): number {
  const { today, yearStart, yearEnd, closures } = input;
  if (today < yearStart || today > yearEnd) return 0;
  const last = lastDayOfMonth(today) < yearEnd ? lastDayOfMonth(today) : yearEnd;
  let count = 0;
  for (let day = today; day <= last; day = addDays(day, 1)) {
    const weekday = weekdayOfDate(day);
    if (weekday === 0 || weekday === 6) continue;
    if (closures.some((c) => c.startsOn <= day && day <= c.endsOn)) continue;
    count += 1;
  }
  return count;
}

/** 일일 전체 상한(USD) = (B − 오늘 이전 이번 달 사용액) ÷ 남은 수업일. 수업일이 0이면 계산 없이 0, 음수가 되면 0. */
export function dailyCap(input: { budgetUsd: number; spentBeforeTodayUsd: number; remainingDays: number }): number {
  if (input.remainingDays <= 0) return 0;
  return Math.max(0, (input.budgetUsd - input.spentBeforeTodayUsd) / input.remainingDays);
}

/** owner가 저장한 값(null = 서버 기본값)과 서버 기본값(환경변수, 없으면 90·30). */
export type StoredAiLimits = { monthlyBudgetUsd: number | null; studentDailyLimit: number | null };
export type AiLimits = { monthlyBudgetUsd: number; studentDailyLimit: number };

/** 유효값(ADR 0039 2절): 월 예산은 서버 설정과 90을 넘지 못하고(낮추기만), 하루 횟수는 저장값이 있으면 그 값이다. */
export function resolveAiLimits(stored: StoredAiLimits, server: AiLimits): AiLimits {
  return {
    monthlyBudgetUsd: Math.min(stored.monthlyBudgetUsd ?? server.monthlyBudgetUsd, server.monthlyBudgetUsd, AI_BUDGET_CEILING_USD),
    studentDailyLimit: stored.studentDailyLimit ?? server.studentDailyLimit,
  };
}

/** 화면에서 새로 넣을 수 있는 월 예산의 최댓값(정수 달러). 1보다 작으면 새 값을 넣을 수 없다. */
export const maxSettableBudgetUsd = (server: AiLimits) => Math.floor(Math.min(server.monthlyBudgetUsd, AI_BUDGET_CEILING_USD));

type MonthSpending = { budgetUsd: number; monthSpentUsd: number; todaySpentUsd: number; remainingSchoolDays: number };

/** 확인창이 보일 것: 바뀐 뒤의 유효값·오늘 상한과, 그 때문에 막히거나 풀리는 것. budget·stopped는 지금 읽은 값이어야 한다. */
export function previewLimitChange(next: StoredAiLimits, server: AiLimits, budget: MonthSpending, stopped: boolean) {
  const after = resolveAiLimits(next, server);
  const todayCapUsd = dailyCap({ budgetUsd: after.monthlyBudgetUsd, spentBeforeTodayUsd: budget.monthSpentUsd - budget.todaySpentUsd, remainingDays: budget.remainingSchoolDays });
  const budgetChanges = after.monthlyBudgetUsd !== budget.budgetUsd;
  const blocksMonth = !stopped && after.monthlyBudgetUsd < budget.budgetUsd && after.monthlyBudgetUsd <= budget.monthSpentUsd;
  // 저장하면 이번 달 합계가 예산 아래인 차단은 값이 그대로여도 풀린다(syncBudgetMarks).
  const reopens = stopped && budget.monthSpentUsd < after.monthlyBudgetUsd;
  const overToday = todayCapUsd > 0 && budget.todaySpentUsd >= todayCapUsd;
  return {
    after,
    todayCapUsd,
    budgetChanges,
    blocksMonth,
    blocksToday: !stopped && !blocksMonth && budgetChanges && overToday,
    reopens,
    stillBlockedToday: reopens && (todayCapUsd <= 0 || overToday),
  };
}

/** 이번 달 예산 차단을 지금 풀 수 있는 방법: 저장만 하면 되거나, 예산을 더 올릴 수 있거나, 없다. */
export function reopenHint(server: AiLimits, budget: Pick<MonthSpending, "budgetUsd" | "monthSpentUsd">): "save" | "raise" | null {
  if (budget.monthSpentUsd < budget.budgetUsd) return "save";
  const max = maxSettableBudgetUsd(server);
  return max > budget.budgetUsd && max > budget.monthSpentUsd ? "raise" : null;
}
