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
