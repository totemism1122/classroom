import { describe, expect, it } from "vitest";
import { dailyCap, lastDayOfMonth, remainingSchoolDays } from "@/modules/ai/budget-calc";
import { estimateMaxCostUsd } from "@/modules/ai/pricing";

// 일일 전체 상한 = (B − 오늘 이전 이번 달 사용액) ÷ 이번 달 남은 수업일 (ADR 0024 3·4절, 사용자 결정 3·6).
// 2026-12-03은 목요일, 2027-01-30은 토요일, 2027-02-01은 월요일이다.
const year = { yearStart: "2026-03-02", yearEnd: "2027-02-26" };

describe("lastDayOfMonth", () => {
  it.each([
    ["2026-12-03", "2026-12-31"],
    ["2027-02-10", "2027-02-28"],
    ["2028-02-10", "2028-02-29"],
    ["2026-11-30", "2026-11-30"],
  ])("%s -> %s", (date, expected) => expect(lastDayOfMonth(date)).toBe(expected));
});

describe("remainingSchoolDays: 오늘부터 월말(또는 학년도 종료)까지의 월~금 − 휴업일", () => {
  type Input = { today: string; yearStart: string; yearEnd: string; closures: { startsOn: string; endsOn: string }[] };
  const cases: [string, Input, number][] = [
    ["오늘이 수업일이면 오늘을 포함", { today: "2026-12-03", ...year, closures: [] }, 21],
    ["월 마지막 날이 수업일이면 1", { today: "2026-12-31", ...year, closures: [] }, 1],
    ["월 바뀜: 다음 달 날짜는 세지 않는다(1월 29일 금)", { today: "2027-01-29", ...year, closures: [] }, 1],
    ["월 바뀜 직후(2월 1일 월)는 새 달 몫만 센다", { today: "2027-02-01", ...year, closures: [] }, 20],
    ["오늘이 토요일이어도 남은 평일이 있으면 센다", { today: "2026-12-05", ...year, closures: [] }, 19],
    ["월말 주말: 남은 수업일 0", { today: "2027-01-30", ...year, closures: [] }, 0],
    ["휴업일(양끝 포함)을 뺀다", { today: "2026-12-03", ...year, closures: [{ startsOn: "2026-12-24", endsOn: "2026-12-25" }] }, 19],
    ["주말에 걸친 휴업 기간은 평일만 뺀다", { today: "2026-12-03", ...year, closures: [{ startsOn: "2026-12-05", endsOn: "2026-12-08" }] }, 19],
    ["겹치는 휴업 기간은 합집합", { today: "2026-12-03", ...year, closures: [{ startsOn: "2026-12-07", endsOn: "2026-12-09" }, { startsOn: "2026-12-08", endsOn: "2026-12-10" }] }, 17],
    ["오늘이 휴업일이면 오늘은 빠진다", { today: "2026-12-03", ...year, closures: [{ startsOn: "2026-12-03", endsOn: "2026-12-03" }] }, 20],
    ["월 전체가 휴업(방학): 0", { today: "2026-12-03", ...year, closures: [{ startsOn: "2026-12-01", endsOn: "2027-01-31" }] }, 0],
    ["학년도 종료가 월중이면 그날까지(12월 18일 금)", { today: "2026-12-03", yearStart: "2026-03-02", yearEnd: "2026-12-18", closures: [] }, 12],
    ["오늘이 학년도 종료일이면 1", { today: "2026-12-18", yearStart: "2026-03-02", yearEnd: "2026-12-18", closures: [] }, 1],
    ["학년도 종료가 주말이면 그 앞 금요일까지(12월 20일 일요일)", { today: "2026-12-14", yearStart: "2026-03-02", yearEnd: "2026-12-20", closures: [] }, 5],
    ["오늘이 학년도 시작 전이면 0", { today: "2026-02-20", yearStart: "2026-03-02", yearEnd: "2027-02-26", closures: [] }, 0],
    ["오늘이 학년도 종료 뒤이면 0", { today: "2027-03-03", yearStart: "2026-03-02", yearEnd: "2027-02-26", closures: [] }, 0],
  ];
  it.each(cases)("%s", (_name, input, expected) => expect(remainingSchoolDays(input)).toBe(expected));
});

describe("dailyCap", () => {
  it.each([
    ["평범한 날", { budgetUsd: 90, spentBeforeTodayUsd: 18, remainingDays: 18 }, 4],
    ["아직 안 썼고 남은 날 하루", { budgetUsd: 90, spentBeforeTodayUsd: 0, remainingDays: 1 }, 90],
    ["남은 수업일 0이면 계산 없이 0", { budgetUsd: 90, spentBeforeTodayUsd: 0, remainingDays: 0 }, 0],
    ["예산 초과(이전 사용액 > B)는 0이지 음수가 아니다", { budgetUsd: 90, spentBeforeTodayUsd: 95, remainingDays: 5 }, 0],
    ["정확히 다 쓴 경우 0", { budgetUsd: 90, spentBeforeTodayUsd: 90, remainingDays: 5 }, 0],
    ["예산 0", { budgetUsd: 0, spentBeforeTodayUsd: 0, remainingDays: 5 }, 0],
  ])("%s", (_name, input, expected) => expect(dailyCap(input)).toBe(expected));
});

describe("estimateMaxCostUsd: 예약에 쓰는 한 건의 최악 비용", () => {
  it("입력 글자 수가 늘면 커지고 출력 상한이 항상 더해진다", () => {
    const small = estimateMaxCostUsd(0);
    expect(small).toBeGreaterThan(0);
    expect(estimateMaxCostUsd(10_000)).toBeGreaterThan(small);
  });
});
