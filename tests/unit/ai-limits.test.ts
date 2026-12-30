import { describe, expect, it } from "vitest";
import { serverAiLimits } from "@/modules/ai/budget";
import { maxSettableBudgetUsd, resolveAiLimits } from "@/modules/ai/budget-calc";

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
