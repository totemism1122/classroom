import { describe, expect, it } from "vitest";
import { serverAiLimits } from "@/modules/ai/budget";
import { dailyCap, maxSettableBudgetUsd, previewLimitChange, reopenHint, resolveAiLimits } from "@/modules/ai/budget-calc";

// ADR 0039 2절: 유효값 = 월 예산 min(저장값 또는 서버 기본값, 서버 기본값, 90), 하루 횟수 = 저장값 또는 서버 기본값.
const none = { monthlyBudgetUsd: null, studentDailyLimit: null };
const effective = (stored: { monthlyBudgetUsd: number | null; studentDailyLimit: number | null }, env: Record<string, string> = {}) => resolveAiLimits(stored, serverAiLimits(env));

describe("AI 한도 유효값", () => {
  it("저장값이 없으면 서버 기본값(환경변수, 없으면 90·30)이다", () => {
    expect(effective(none)).toEqual({ monthlyBudgetUsd: 90, studentDailyLimit: 30 });
    expect(effective(none, { AI_MONTHLY_BUDGET_USD: "50", AI_DAILY_LIMIT_PER_STUDENT: "12" })).toEqual({ monthlyBudgetUsd: 50, studentDailyLimit: 12 });
  });

  it("월 예산은 환경변수가 90보다 커도 90을 넘지 않는다", () => {
    expect(effective(none, { AI_MONTHLY_BUDGET_USD: "200" }).monthlyBudgetUsd).toBe(90);
    expect(effective({ ...none, monthlyBudgetUsd: 80 }, { AI_MONTHLY_BUDGET_USD: "200" }).monthlyBudgetUsd).toBe(80);
  });

  it("월 예산은 화면에서 낮출 수만 있다: 서버 설정이 더 낮으면 서버 설정이다", () => {
    expect(effective({ ...none, monthlyBudgetUsd: 80 }, { AI_MONTHLY_BUDGET_USD: "30" }).monthlyBudgetUsd).toBe(30);
    expect(effective({ ...none, monthlyBudgetUsd: 20 }, { AI_MONTHLY_BUDGET_USD: "30" }).monthlyBudgetUsd).toBe(20);
    expect(effective({ ...none, monthlyBudgetUsd: 80 }, { AI_MONTHLY_BUDGET_USD: "0" }).monthlyBudgetUsd).toBe(0);
  });

  it("하루 횟수는 저장값이 서버 설정보다 높아도 저장값이다", () => {
    expect(effective({ ...none, studentDailyLimit: 100 }, { AI_DAILY_LIMIT_PER_STUDENT: "12" }).studentDailyLimit).toBe(100);
  });

  it("화면에서 넣을 수 있는 월 예산의 최댓값은 서버 설정과 90 중 작은 정수다", () => {
    expect([200, 90, 30, 12.5, 0].map((monthlyBudgetUsd) => maxSettableBudgetUsd({ monthlyBudgetUsd, studentDailyLimit: 30 }))).toEqual([90, 90, 30, 12, 0]);
  });
});

// 확인창과 차단 안내의 판단. 예산 90·남은 수업일 10·이번 달 40(오늘 30)을 쓴 상태를 바탕으로 한다.
describe("한도 바꾸기 미리 보기", () => {
  const server = { monthlyBudgetUsd: 90, studentDailyLimit: 30 };
  const budget = { budgetUsd: 90, monthSpentUsd: 40, todaySpentUsd: 3, remainingSchoolDays: 10 };
  const preview = (monthlyBudgetUsd: number | null, over: Partial<typeof budget> = {}, stopped = false) =>
    previewLimitChange({ monthlyBudgetUsd, studentDailyLimit: null }, server, { ...budget, ...over }, stopped);

  it("바뀐 뒤의 오늘 상한은 서버와 같은 식이다", () => {
    expect(preview(50).todayCapUsd).toBe(dailyCap({ budgetUsd: 50, spentBeforeTodayUsd: 37, remainingDays: 10 }));
  });

  it("이번 달 사용액 이하로 낮추면 이번 달이 막힌다", () => {
    expect(preview(40)).toMatchObject({ blocksMonth: true, blocksToday: false, reopens: false });
    expect(preview(41)).toMatchObject({ blocksMonth: false });
  });

  it("오늘 쓴 금액이 새 상한 이상이면 오늘이 막힌다", () => {
    expect(preview(90).blocksToday).toBe(false); // 상한 (90-37)/10 = 5.3
    expect(preview(41, { monthSpentUsd: 40, todaySpentUsd: 3 }).blocksToday).toBe(true); // 상한 (41-37)/10 = 0.4
  });

  it("차단된 달: 합계가 새 예산 아래면 풀리고(값이 그대로여도), 오늘 상한을 넘겼으면 오늘은 계속 막힌다", () => {
    expect(preview(90, { budgetUsd: 50, monthSpentUsd: 60, todaySpentUsd: 0 }, true)).toMatchObject({ reopens: true, stillBlockedToday: false, blocksToday: false });
    expect(preview(90, { budgetUsd: 50, monthSpentUsd: 60, todaySpentUsd: 50 }, true)).toMatchObject({ reopens: true, stillBlockedToday: true, blocksToday: false });
    expect(preview(null, { monthSpentUsd: 60, todaySpentUsd: 0 }, true).reopens).toBe(true);
    expect(preview(55, { budgetUsd: 50, monthSpentUsd: 60 }, true)).toMatchObject({ reopens: false, blocksToday: false, blocksMonth: false });
  });

  it("차단 안내는 지금 할 수 있는 일만 말한다", () => {
    expect(reopenHint(server, { budgetUsd: 90, monthSpentUsd: 60 })).toBe("save"); // 저장만 하면 열린다
    expect(reopenHint(server, { budgetUsd: 50, monthSpentUsd: 50 })).toBe("raise");
    expect(reopenHint(server, { budgetUsd: 90, monthSpentUsd: 90 })).toBeNull();
    expect(reopenHint({ ...server, monthlyBudgetUsd: 200 }, { budgetUsd: 90, monthSpentUsd: 91 })).toBeNull();
    expect(reopenHint(server, { budgetUsd: 50, monthSpentUsd: 95 })).toBeNull();
  });
});
