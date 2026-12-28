import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { fromDateColumn, toDateColumn, today } from "@/lib/time";
import { record } from "@/modules/audit";
import { AI_DEFAULT_MONTHLY_BUDGET_USD, AI_DEFAULT_STUDENT_DAILY_LIMIT } from "./constants";
import { dailyCap, lastDayOfMonth, remainingSchoolDays } from "./budget-calc";
import { monthStartOf } from "./state";

// AI 예산(ADR 0024 3·4절, 절대 규칙 6): 일일 전체 상한 계산의 DB 쪽과 80%·100% 처리.
// 예산 판정은 ai_usage_daily(KST 날짜별 비용 합계)만 읽는다. 메시지·스레드가 지워져도 이미 쓴 예산이 되살아나지 않는다.

export const WARN_RATIO = 0.8;


/** 월 예산 B(USD). 환경변수 AI_MONTHLY_BUDGET_USD, 없거나 음수·숫자가 아니면 90. */
export function monthlyBudgetUsd(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.AI_MONTHLY_BUDGET_USD ?? "");
  return env.AI_MONTHLY_BUDGET_USD && Number.isFinite(value) && value >= 0 ? value : AI_DEFAULT_MONTHLY_BUDGET_USD;
}

/** 학생당 일일 질문 횟수. 환경변수 AI_DAILY_LIMIT_PER_STUDENT, 없거나 양의 정수가 아니면 30. */
export function studentDailyLimit(env: Record<string, string | undefined> = process.env): number {
  const value = Number(env.AI_DAILY_LIMIT_PER_STUDENT ?? "");
  return Number.isInteger(value) && value > 0 ? value : AI_DEFAULT_STUDENT_DAILY_LIMIT;
}

export type BudgetSnapshot = {
  /** 이번 KST 달의 1일(YYYY-MM-01) */
  month: string;
  budgetUsd: number;
  /** 이번 달 사용액(오늘 포함) */
  monthSpentUsd: number;
  /** 100% 자동 차단이 걸린 달의 1일. 이번 달과 같으면 지금 꺼져 있다. */
  budgetStoppedMonth: string | null;
  budgetWarnedMonth: string | null;
  /** 오늘(KST)부터 월말(학년도 종료가 빠르면 그날)까지의 수업일 수. 속한 학년도가 없으면 0 */
  remainingSchoolDays: number;
  /** 오늘 하루 전체 상한(USD). 남은 수업일이 0이면 0 */
  todayCapUsd: number;
  todaySpentUsd: number;
  todayRequestCount: number;
};

type Reader = Pick<Prisma.TransactionClient, "aiUsageDaily" | "aiGlobal" | "schoolYear">;

/** 이번 달 사용액·차단 상태·남은 수업일·오늘 상한·오늘 사용액. 예약(limits.ts)과 owner 화면(이슈 151)이 쓴다. */
export async function getBudgetSnapshot(at: Date, client: Reader = db): Promise<BudgetSnapshot> {
  const date = today(at);
  const month = monthStartOf(at);
  const todayColumn = toDateColumn(date);
  const [before, todayRow, global, year] = await Promise.all([
    client.aiUsageDaily.aggregate({ _sum: { costUsd: true }, where: { onDate: { gte: toDateColumn(month), lt: todayColumn } } }),
    client.aiUsageDaily.findUnique({ where: { onDate: todayColumn }, select: { costUsd: true, requestCount: true } }),
    client.aiGlobal.findUnique({ where: { id: 1 }, select: { budgetStoppedMonth: true, budgetWarnedMonth: true } }),
    client.schoolYear.findFirst({
      where: { startsOn: { lte: todayColumn }, endsOn: { gte: todayColumn } },
      orderBy: { year: "desc" },
      select: { startsOn: true, endsOn: true, closures: { select: { startsOn: true, endsOn: true } } },
    }),
  ]);
  const budgetUsd = monthlyBudgetUsd();
  const spentBeforeToday = Number(before._sum.costUsd ?? 0);
  const todaySpentUsd = Number(todayRow?.costUsd ?? 0);
  const remaining = year
    ? remainingSchoolDays({
        today: date,
        yearStart: fromDateColumn(year.startsOn),
        yearEnd: fromDateColumn(year.endsOn),
        closures: year.closures.map((c) => ({ startsOn: fromDateColumn(c.startsOn), endsOn: fromDateColumn(c.endsOn) })),
      })
    : 0;
  return {
    month,
    budgetUsd,
    monthSpentUsd: spentBeforeToday + todaySpentUsd,
    budgetStoppedMonth: global?.budgetStoppedMonth ? fromDateColumn(global.budgetStoppedMonth) : null,
    budgetWarnedMonth: global?.budgetWarnedMonth ? fromDateColumn(global.budgetWarnedMonth) : null,
    remainingSchoolDays: remaining,
    todayCapUsd: dailyCap({ budgetUsd, spentBeforeTodayUsd: spentBeforeToday, remainingDays: remaining }),
    todaySpentUsd,
    todayRequestCount: todayRow?.requestCount ?? 0,
  };
}

/** ai_usage_daily(KST 날짜별 비용 합계)에 한 호출을 더한다. */
async function addDailyUsage(tx: Pick<Prisma.TransactionClient, "$executeRaw">, at: Date, cost: number): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "ai_usage_daily" ("on_date", "cost_usd", "request_count", "updated_at") VALUES (${toDateColumn(today(at))}::date, ${cost.toFixed(6)}::numeric, 1, now())
    ON CONFLICT ("on_date") DO UPDATE SET "cost_usd" = "ai_usage_daily"."cost_usd" + EXCLUDED."cost_usd", "request_count" = "ai_usage_daily"."request_count" + 1, "updated_at" = now()`;
}

/**
 * 한 호출의 실제 비용을 더하고 80%·100%를 처리한다. 호출한 쪽의 트랜잭션 안에서 부른다(메시지 기록과 한 트랜잭션).
 * 동시에 두 호출이 같은 선을 넘어도 알림은 한 번이다: 조건부 UPDATE가 갱신한 행이 1일 때만 알림을 만든다(행 잠금이 둘을 줄 세운다).
 */
export async function settleUsage(tx: Prisma.TransactionClient, at: Date, cost: number): Promise<void> {
  await addDailyUsage(tx, at, cost);
  const budget = monthlyBudgetUsd();
  if (budget <= 0) return;
  const month = monthStartOf(at);
  const sum = await tx.aiUsageDaily.aggregate({ _sum: { costUsd: true }, where: { onDate: { gte: toDateColumn(month), lte: toDateColumn(lastDayOfMonth(month)) } } });
  const spent = Number(sum._sum.costUsd ?? 0);
  if (spent < budget * WARN_RATIO) return;

  const monthColumn = toDateColumn(month);
  await tx.$executeRaw`INSERT INTO "ai_global" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING`;
  if (spent >= budget) {
    // 100%: 80% 표지도 같이 정해 80% 알림이 뒤따르지 않게 한다. owner의 enabled는 건드리지 않는다.
    const changed = await tx.$executeRaw`
      UPDATE "ai_global" SET "budget_stopped_month" = ${monthColumn}::date, "budget_warned_month" = ${monthColumn}::date, "updated_at" = now()
      WHERE "id" = 1 AND "budget_stopped_month" IS DISTINCT FROM ${monthColumn}::date`;
    if (changed === 1) await notify(tx, "stop", month, budget, spent);
    return;
  }
  const changed = await tx.$executeRaw`
    UPDATE "ai_global" SET "budget_warned_month" = ${monthColumn}::date, "updated_at" = now()
    WHERE "id" = 1 AND "budget_warned_month" IS DISTINCT FROM ${monthColumn}::date`;
  if (changed === 1) await notify(tx, "warn", month, budget, spent);
}

const usd = (value: number) => `$${value.toFixed(2)}`;

const MESSAGES = {
  warn: (budget: number, spent: number) => `이번 달 AI 사용액이 월 예산 ${usd(budget)}의 80%(${usd(spent)})에 도달했습니다. 100%가 되면 이번 달 AI 질문이 학교 전체에서 자동으로 꺼집니다.`,
  stop: (budget: number) => `이번 달 AI 예산 ${usd(budget)}을 모두 사용해 학교 전체 AI 질문을 껐습니다. 다음 달 1일에 자동으로 다시 켜집니다.`,
};

/** 수신자: 비활성이 아닌 owner 전원 + AI를 켠 강좌의 교사 전원의 합집합(한 사람에게 한 건). 강좌·학생 없는 교사 개인 알림이다(ADR 0023 3절). */
async function notify(tx: Prisma.TransactionClient, kind: "warn" | "stop", month: string, budget: number, spent: number): Promise<void> {
  const recipients = await tx.teacher.findMany({
    where: { disabledAt: null, OR: [{ role: "owner" }, { courses: { some: { aiSettings: { enabled: true } } } }] },
    select: { id: true },
  });
  const body = kind === "warn" ? MESSAGES.warn(budget, spent) : MESSAGES.stop(budget);
  await tx.notification.createMany({ data: recipients.map((teacher) => ({ teacherId: teacher.id, kind: "ai_budget", body })) });
  await record({ actorType: "system", actorId: null, action: kind === "warn" ? "ai.budget.warn" : "ai.budget.stop", meta: { month, recipients: recipients.length } }, tx);
}
