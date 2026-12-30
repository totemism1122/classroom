import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as globalGet } from "@/app/api/admin/ai/global/route";
import { PUT as limitsPut } from "@/app/api/admin/ai/limits/route";
import { GET as settingsGet } from "@/app/api/admin/courses/[courseId]/ai/settings/route";
import { db } from "@/lib/db";
import { toDateColumn } from "@/lib/time";
import { setAiLimits } from "@/modules/ai/admin";
import { getBudgetSnapshot, settleUsage } from "@/modules/ai/budget";
import type { StoredAiLimits } from "@/modules/ai/budget-calc";
import { getAiQuota, reserveAiCall } from "@/modules/ai/limits";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { expectWaiting, hold } from "./support/locks";
import { resetDb } from "./support/reset";

// ADR 0039(이슈 311): 관리 교사가 학생당 하루 횟수·월 예산을 바꾼다. 실제 DB와 라우트 핸들러.
// 시계는 2094-12-02(목) 12:00 KST: 학년도 안이고 이번 달 남은 수업일은 22일이다.
const NOW = new Date("2094-12-02T03:00:00Z");
const MONTH = "2094-12-01";
const DAYS = 22;
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let owner: { id: string };
let course: { id: string };
let student: { id: string };
let sessionOwner: string;
let sessionOther: string;
let sessionStudent: string;

const nothing: StoredAiLimits = { monthlyBudgetUsd: null, studentDailyLimit: null };
const put = (body: unknown, as: string | undefined = sessionOwner) => call(limitsPut, "PUT", "/api/admin/ai/limits", { as, body });
const change = (next: StoredAiLimits, expected = nothing) => setAiLimits(owner.id, { ...next, expected });
const row = () => db.aiGlobal.findUnique({ where: { id: 1 } });
const marks = async () => {
  const { budgetWarnedMonth, budgetStoppedMonth } = await getBudgetSnapshot(NOW);
  return [budgetWarnedMonth, budgetStoppedMonth];
};
const spend = (cost: number) => db.aiUsageDaily.create({ data: { onDate: toDateColumn(MONTH), costUsd: cost.toFixed(6), requestCount: 1 } });
const settle = (cost: number) => db.$transaction((tx) => settleUsage(tx, NOW, cost));
const notes = () => db.notification.findMany({ where: { kind: "ai_budget" } });
const context = () => ({ studentId: student.id, courseId: course.id, now: NOW });

beforeAll(async () => {
  await resetDb();
  owner = await makeTeacher({ role: "owner" });
  const other = await makeTeacher({ role: "teacher" });
  course = await makeCourse({ teacher: owner, year: await makeSchoolYear() });
  student = await makeStudent({ course, number: 1, name: "가학생" });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sessionOwner = (await createSession({ teacherId: owner.id })).token;
  sessionOther = (await createSession({ teacherId: other.id })).token;
  sessionStudent = (await createSession({ studentId: student.id })).token;
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  await db.aiMessage.deleteMany();
  await db.aiThread.deleteMany();
  await db.aiUsageDaily.deleteMany();
  await db.aiGlobal.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany({ where: { action: { startsWith: "ai." } } });
});
afterEach(() => vi.unstubAllEnvs());

describe("PUT /api/admin/ai/limits", () => {
  const body = { monthlyBudgetUsd: 50, studentDailyLimit: 40, expected: nothing };

  it("owner만 바꾼다: 일반 교사·학생 403, 무세션 401", async () => {
    for (const [as, status] of [[sessionOther, 403], [sessionStudent, 403], [undefined, 401]] as const) {
      cookie.token = undefined;
      expect((await call(limitsPut, "PUT", "/api/admin/ai/limits", { as, body })).status).toBe(status);
    }
    expect(await row()).toBeNull();
  });

  it("저장하고, 감사 기록에 전·후를 남기며, 읽기에 저장값·서버 기본값·유효값을 준다", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "12");
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ studentDailyLimit: 40, budget: { budgetUsd: 50 }, limits: { stored: { monthlyBudgetUsd: 50, studentDailyLimit: 40 }, server: { monthlyBudgetUsd: 90, studentDailyLimit: 12 } } });
    expect(await json(await call(globalGet, "GET", "/api/admin/ai/global", { as: sessionOwner }))).toMatchObject({ limits: { stored: { monthlyBudgetUsd: 50, studentDailyLimit: 40 } } });
    const settings = await call(settingsGet, "GET", `/api/admin/courses/${course.id}/ai/settings`, { as: sessionOwner, params: { courseId: course.id } });
    expect(await json(settings)).toMatchObject({ studentDailyLimit: 40 });
    const logs = await db.auditLog.findMany({ where: { action: "ai.limits" } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ actorId: owner.id, courseId: null, meta: { budgetFrom: null, budgetTo: 50, limitFrom: null, limitTo: 40 } });
  });

  it("null은 서버 기본값으로 되돌린다", async () => {
    await change({ monthlyBudgetUsd: 50, studentDailyLimit: 40 });
    const res = await put({ ...nothing, expected: { monthlyBudgetUsd: 50, studentDailyLimit: 40 } });
    expect(await json(res)).toMatchObject({ studentDailyLimit: 30, budget: { budgetUsd: 90 }, limits: { stored: nothing } });
  });

  it("범위 밖·정수 아님·모르는 키·expected 없음은 400이다", async () => {
    const bad = [
      {},
      { ...body, monthlyBudgetUsd: 0 },
      { ...body, monthlyBudgetUsd: 91 },
      { ...body, monthlyBudgetUsd: 1.5 },
      { ...body, monthlyBudgetUsd: "50" },
      { ...body, studentDailyLimit: 0 },
      { ...body, studentDailyLimit: 101 },
      { monthlyBudgetUsd: 50, studentDailyLimit: 40 },
      { ...body, expected: { monthlyBudgetUsd: null } },
      { ...body, enabled: true },
    ];
    for (const value of bad) expect((await put(value)).status, JSON.stringify(value)).toBe(400);
    expect(await row()).toBeNull();
    expect((await put({ monthlyBudgetUsd: 1, studentDailyLimit: 100, expected: nothing })).status).toBe(200);
  });

  it("월 예산은 서버 설정보다 높게 새로 넣을 수 없다. 이미 저장된 값은 그대로 두고 횟수만 바꿀 수 있다", async () => {
    await change({ monthlyBudgetUsd: 80, studentDailyLimit: null });
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", "30");
    const stored = { monthlyBudgetUsd: 80, studentDailyLimit: null };
    expect((await put({ monthlyBudgetUsd: 31, studentDailyLimit: null, expected: stored })).status).toBe(400);
    expect((await put({ monthlyBudgetUsd: 80, studentDailyLimit: 5, expected: stored })).status).toBe(200);
  });

  it("다른 화면에서 먼저 바꿨으면 409이고 아무것도 바꾸지 않는다", async () => {
    await change({ monthlyBudgetUsd: 50, studentDailyLimit: null });
    const res = await put(body);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("conflict");
    expect(await row()).toMatchObject({ monthlyBudgetUsd: 50, studentDailyLimit: null });
    expect(await db.auditLog.count({ where: { action: "ai.limits" } })).toBe(1);
  });
});

describe("바꾼 값의 판정", () => {
  const ask = async (n: number) => {
    const thread = await db.aiThread.create({ data: { courseId: course.id, studentId: student.id, createdAt: NOW } });
    await db.aiMessage.createMany({ data: Array.from({ length: n }, () => ({ threadId: thread.id, courseId: course.id, studentId: student.id, role: "user" as const, content: "q", createdAt: NOW })) });
  };

  it("횟수를 낮추면 남은 횟수가 0이 되고, 올리면 그만큼 다시 쓴다", async () => {
    await ask(5);
    await change({ monthlyBudgetUsd: null, studentDailyLimit: 3 });
    expect((await getAiQuota(context(), NOW)).remaining).toBe(0);
    await expect(reserveAiCall({ ...context(), estimatedCostUsd: 0.001 })).rejects.toMatchObject({ status: 429, code: "ai_student_limit", message: expect.stringContaining("(3회)") });
    await change({ monthlyBudgetUsd: null, studentDailyLimit: 7 }, { monthlyBudgetUsd: null, studentDailyLimit: 3 });
    expect((await getAiQuota(context(), NOW)).remaining).toBe(2);
    (await reserveAiCall({ ...context(), estimatedCostUsd: 0.001 })).release();
  });

  it("예산을 낮추면 오늘 전체 상한이 바로 달라진다", async () => {
    await change({ monthlyBudgetUsd: 22, studentDailyLimit: null });
    expect((await getBudgetSnapshot(NOW)).todayCapUsd).toBeCloseTo(22 / DAYS, 9);
  });

  it("이번 달 사용액 아래로 낮추면 차단 표지와 알림이 한 번, 다시 올리면 열린다", async () => {
    await spend(40);
    await change({ monthlyBudgetUsd: 40, studentDailyLimit: null });
    expect(await marks()).toEqual([MONTH, MONTH]);
    expect(await notes()).toHaveLength(1);
    expect((await notes())[0].body).toContain("$40.00");
    expect((await getAiQuota(context(), NOW)).blocked).toBe("monthly_budget");
    // 횟수만 바꾸면 차단은 그대로고 알림도 더 가지 않는다
    await change({ monthlyBudgetUsd: 40, studentDailyLimit: 50 }, { monthlyBudgetUsd: 40, studentDailyLimit: null });
    expect(await marks()).toEqual([MONTH, MONTH]);
    expect(await notes()).toHaveLength(1);
    await change({ monthlyBudgetUsd: 90, studentDailyLimit: 50 }, { monthlyBudgetUsd: 40, studentDailyLimit: 50 });
    expect(await marks()).toEqual([null, null]); // 40/90은 80% 아래라 경고 표지도 지운다
    expect((await getAiQuota(context(), NOW)).blocked).toBeNull();
  });

  it("올려도 80% 이상이면 차단만 풀고 경고 표지는 둔다(알림 다시 없음)", async () => {
    await spend(40);
    await change({ monthlyBudgetUsd: 40, studentDailyLimit: null });
    await change({ monthlyBudgetUsd: 45, studentDailyLimit: null }, { monthlyBudgetUsd: 40, studentDailyLimit: null });
    expect(await marks()).toEqual([MONTH, null]);
    expect(await notes()).toHaveLength(1);
  });

  it("80% 이상으로 낮추면 경고만 보낸다", async () => {
    await spend(40);
    await change({ monthlyBudgetUsd: 45, studentDailyLimit: null });
    expect(await marks()).toEqual([MONTH, null]);
    // 실제 사용액이 80%와 섞여 읽히지 않는다
    expect((await notes())[0].body).toContain("월 예산 $45.00의 80%를 넘었습니다(사용액 $40.00)");
  });

  it("서버 설정을 올린 뒤에는 저장값이 그대로여도 저장하면 차단이 풀린다", async () => {
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", "50");
    await spend(60);
    await settle(0);
    expect(await marks()).toEqual([MONTH, MONTH]);
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", "90");
    await change(nothing);
    expect(await marks()).toEqual([null, null]);
  });

  it("합계가 유효 예산 이상이면 저장해도 차단은 그대로다", async () => {
    await spend(90);
    await settle(0);
    await change(nothing);
    expect(await marks()).toEqual([MONTH, MONTH]);
    expect(await notes()).toHaveLength(1);
  });

  it("서버 예산이 0이면 바꿔도 '모두 사용' 알림이 나가지 않는다", async () => {
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", "0");
    await change({ monthlyBudgetUsd: null, studentDailyLimit: 10 });
    await settle(0.001);
    expect(await marks()).toEqual([null, null]);
    expect(await notes()).toHaveLength(0);
  });

  it("정산은 낮춘 예산으로 80%·100%를 센다", async () => {
    await change({ monthlyBudgetUsd: 10, studentDailyLimit: null });
    await settle(10);
    expect(await marks()).toEqual([MONTH, MONTH]);
  });
});

// 잠금을 잡은 채로 붙들고 상대가 기다리는 것을 본 뒤 놓는다. lockAiGlobal의 FOR UPDATE가 없으면 첫 시험이 실패한다(행을 고치지 않는 정산은 그 잠금으로만 줄을 선다).
describe("바꾸기와 정산이 겹칠 때(실제 DB 잠금)", () => {
  beforeEach(async () => {
    await db.aiGlobal.create({ data: { id: 1 } });
    await spend(25);
  });

  it("정산이 먼저면 바꾸기는 기다렸다가 그 비용까지 보고 차단한다", async () => {
    const release = await hold((tx) => settleUsage(tx, NOW, 10)); // 35 / 90: 아직 아무 선도 넘지 않는다
    let changing: Promise<void> | undefined;
    try {
      changing = change({ monthlyBudgetUsd: 30, studentDailyLimit: null });
      await expectWaiting(changing);
    } finally {
      await release();
    }
    await changing;
    expect(await marks()).toEqual([MONTH, MONTH]);
    expect(await notes()).toHaveLength(1);
  });

  it("바꾸기가 먼저면 정산은 기다렸다가 새 예산으로 센다", async () => {
    const release = await hold((tx) => tx.aiGlobal.update({ where: { id: 1 }, data: { monthlyBudgetUsd: 40 } }));
    let settling: Promise<void> | undefined;
    try {
      settling = settle(10); // 35 / 40 = 80% 이상
      await expectWaiting(settling);
    } finally {
      await release();
    }
    await settling;
    expect(await marks()).toEqual([MONTH, null]);
  });

  it("다른 바꾸기가 먼저면 기다렸다가 그 값을 보고 409다", async () => {
    const release = await hold((tx) => tx.aiGlobal.update({ where: { id: 1 }, data: { monthlyBudgetUsd: 40 } }));
    let changing: Promise<unknown> | undefined;
    try {
      changing = change({ monthlyBudgetUsd: 50, studentDailyLimit: null }).catch((error: unknown) => error);
      await expectWaiting(changing);
    } finally {
      await release();
    }
    expect(await changing).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ monthlyBudgetUsd: 40 });
  });
});
