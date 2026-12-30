import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as askRoute from "@/app/api/courses/[courseId]/ai/ask/route";
import { db } from "@/lib/db";
import { toDateColumn, today } from "@/lib/time";
import { getBudgetSnapshot, settleUsage } from "@/modules/ai/budget";
import { AiNotBilledError, type AiClient, type AiStreamEvent } from "@/modules/ai/client";
import { getAiQuota, reserveAiCall, RESERVATION_TTL_MS } from "@/modules/ai/limits";
import { costUsd, estimateMaxCostUsd } from "@/modules/ai/pricing";
import { createSession } from "@/modules/auth/session";
import { errorCode, routeCaller } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// AI 한도·예산(이슈 #150, ADR 0024 3·4절): 동시 요청에서도 학생 일일 한도와 일일 전체 상한을 넘지 않고, 80%·100% 알림은 한 번만 간다.
// 실제 DB와 라우트 핸들러, 가짜 Anthropic 클라이언트. 실제 API는 부르지 않는다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const seam = vi.hoisted(() => ({ client: undefined as unknown, gate: undefined as Promise<void> | undefined }));
vi.mock("@/modules/ai/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/ai/client")>();
  return { ...actual, getAiClient: () => seam.client };
});

const call = routeCaller((token) => (cookie.token = token));

// 2094-12-02(목) 12:00 KST. makeWorld의 학년도(2094-03-02~2095-02-28) 안이고 이번 달 남은 수업일은 22일이다.
const NOW = new Date("2094-12-02T03:00:00Z");
const MONTH = "2094-12-01";
const DAYS = 22; // 12/2(목)·12/3(금) + 12/6~31의 평일 20일
const USAGE = { inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 500, cacheReadTokens: 2000 };
const CALL_COST = costUsd(USAGE);
const script: AiStreamEvent[] = [{ type: "text", text: "힌트입니다." }, { type: "usage", usage: USAGE }, { type: "end" }];
const requests: number[] = [];
const fakeClient = (): AiClient => ({
  async *stream(request) {
    requests.push(JSON.stringify(request.system).length + JSON.stringify(request.messages).length);
    // 열어 줄 때까지 답을 보내지 않는다(askAllBeforeAnswering)
    await seam.gate;
    for (const event of script) yield event;
  },
});

let world: World;
let courseA: string;
let problem: string;
const sessions = new Map<string, string>();

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  cookie.token = undefined;
  requests.length = 0;
  seam.client = fakeClient();
  seam.gate = undefined;
  await resetRuntime();
  await db.aiUsageDaily.deleteMany();
  await db.aiGlobal.deleteMany();
  await db.notification.deleteMany();
  await db.aiMessage.deleteMany();
  await db.aiThread.deleteMany();
  await db.schoolClosure.deleteMany();
  sessions.clear();
  sessions.set("a1", (await createSession({ studentId: world.studentA1.id })).token);
  const unitA = (await db.unit.findFirst({ where: { courseId: courseA } })) ?? (await db.unit.create({ data: { courseId: courseA, chapter: "1", section: "1-1", title: "단원 A", sort: 1 } }));
  problem = (await db.problem.findFirst({ where: { unitId: unitA.id } }))?.id ?? (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "x + 1 = 3일 때 x를 구하시오.", published: true } })).id;
  await db.aiSettings.upsert({ where: { courseId: courseA }, create: { courseId: courseA, enabled: true }, update: { enabled: true } });
});
afterEach(() => vi.unstubAllEnvs());

const ask = (token: string, body: unknown = { message: "어디서 시작해요?", problemId: problem }) =>
  call(askRoute.POST, "POST", `/api/courses/${courseA}/ai/ask`, { as: token, body, params: { courseId: courseA } });
const drain = async (res: Response) => (res.status === 200 ? (await res.text(), 200) : res.status);
const monthRow = (date: string) => toDateColumn(date);
const seedUsage = (onDate: string, cost: number) => db.aiUsageDaily.upsert({ where: { onDate: monthRow(onDate) }, create: { onDate: monthRow(onDate), costUsd: cost.toFixed(6), requestCount: 1 }, update: { costUsd: cost.toFixed(6) } });

/**
 * 모든 요청의 한도 검사가 끝날 때까지 어떤 답도 끝나지 않게 한다. 앞 요청이 먼저 끝나 예약이 실제 비용(추정보다 작다)으로 바뀌면
 * 뒤 요청이 하나 더 들어가는 것이 정상이라, 건수를 세려면 겹침을 시간이 아니라 신호로 만들어야 한다.
 */
async function askAllBeforeAnswering(tokens: string[]): Promise<{ results: Response[]; statuses: number[] }> {
  let open = () => {};
  seam.gate = new Promise<void>((resolve) => (open = resolve));
  const results = await Promise.all(tokens.map((token) => ask(token)));
  open();
  return { results, statuses: await Promise.all(results.map(drain)) };
}

/** 학생 n명(A 강좌)의 세션 토큰 */
async function manyStudents(n: number): Promise<string[]> {
  const tokens: string[] = [];
  for (let i = 0; i < n; i++) {
    const student = await makeStudent({ course: world.courseA });
    tokens.push((await createSession({ studentId: student.id })).token);
  }
  return tokens;
}

describe("동시 요청: 학생 일일 한도", () => {
  it("같은 학생이 Promise.all로 40건을 보내도 30건만 통과하고 나머지는 429 ai_student_limit이다", async () => {
    const token = sessions.get("a1")!;
    const { results, statuses } = await askAllBeforeAnswering(Array.from({ length: 40 }, () => token));
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    expect(await errorCode(results[statuses.indexOf(429)])).toBe("ai_student_limit");
    expect(await db.aiMessage.count({ where: { studentId: world.studentA1.id, role: "user" } })).toBe(30);
    expect(requests).toHaveLength(30);
    // 다 끝난 뒤에는 예약이 풀려 있다: 한도 31번째는 여전히 막힌다(기록된 30건이 센다)
    expect(await drain(await ask(token))).toBe(429);
  });

  it("환경변수 AI_DAILY_LIMIT_PER_STUDENT가 한도다(없거나 잘못된 값이면 30)", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "3");
    const token = sessions.get("a1")!;
    const statuses = await Promise.all((await Promise.all(Array.from({ length: 5 }, () => ask(token)))).map(drain));
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
  });

  it("어제 질문은 오늘 한도에 세지 않는다(KST 0시 기준)", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "1");
    const token = sessions.get("a1")!;
    expect(await drain(await ask(token))).toBe(200);
    expect(await drain(await ask(token))).toBe(429);
    await db.aiMessage.updateMany({ data: { createdAt: new Date("2094-12-01T14:59:00Z") } }); // 12/1 23:59 KST
    expect(await drain(await ask(token))).toBe(200);
  });

  it("예약을 풀지 못해도 만료되면 다음 검사가 버린다", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "1");
    const context = { studentId: world.studentA2.id, courseId: courseA, now: NOW, estimatedCostUsd: 0.0001 };
    const held = await reserveAiCall(context);
    await expect(reserveAiCall(context)).rejects.toMatchObject({ status: 429 });
    vi.setSystemTime(new Date(NOW.getTime() + RESERVATION_TTL_MS + 1));
    const again = await reserveAiCall(context);
    again.release();
    held.release();
  });
});

describe("동시 요청: 일일 전체 상한", () => {
  it("남은 상한이 몇 건 몫뿐일 때 여러 학생이 동시에 보내도 그 건수만 통과한다", async () => {
    // 1건을 먼저 보내 한 건의 예약 추정값을 얻는다.
    expect(await drain(await ask(sessions.get("a1")!))).toBe(200);
    const estimate = estimateMaxCostUsd(requests[0]);
    expect(estimate).toBeGreaterThan(CALL_COST);
    // 오늘 상한 = B ÷ 22일 = 오늘 쓴 CALL_COST + 추정값의 3.5배라 추정값 기준 3건이 들어간다.
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", String(((CALL_COST + estimate * 3.5) * DAYS).toFixed(9)));
    const { results, statuses } = await askAllBeforeAnswering(await manyStudents(8));
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(await errorCode(results[statuses.indexOf(429)])).toBe("ai_daily_cap");
    const snapshot = await getBudgetSnapshot(NOW);
    expect(snapshot.todaySpentUsd).toBeLessThanOrEqual(snapshot.todayCapUsd);
    expect(snapshot.todaySpentUsd).toBeCloseTo(CALL_COST * 4, 6);
  });

  it("거절된 호출은 예약을 풀어 다음 호출이 들어간다(청구가 없으면 사용량도 없다)", async () => {
    seam.client = {
      async *stream(request) {
        requests.push(JSON.stringify(request.system).length + JSON.stringify(request.messages).length);
        throw new AiNotBilledError("overloaded");
      },
    } satisfies AiClient;
    expect(await drain(await ask(sessions.get("a1")!))).toBe(200);
    // 오늘 상한을 한 건의 추정값 1.5배로 낮춘다: 예약이 풀리지 않으면 두 번째부터 막힌다.
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", String((estimateMaxCostUsd(requests[0]) * 1.5 * DAYS).toFixed(9)));
    for (let i = 0; i < 3; i++) expect(await drain(await ask(sessions.get("a1")!))).toBe(200); // 스트림은 시작되고 error 이벤트로 끝난다
    expect(await db.aiUsageDaily.count()).toBe(0);
  });

  it("남은 수업일이 0이거나 학년도 밖이면 상한 0이라 429다", async () => {
    vi.setSystemTime(new Date("2095-03-10T03:00:00Z")); // 학년도(2095-02-28) 뒤
    const token = (await createSession({ studentId: world.studentA1.id })).token;
    const res = await ask(token);
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("ai_daily_cap");
    expect(requests).toHaveLength(0);
  });

  it("휴업일이 월 전체를 덮으면 상한 0이고 휴업일을 지우면 다시 열린다", async () => {
    const closure = await db.schoolClosure.create({ data: { schoolYearId: world.year.id, startsOn: toDateColumn("2094-12-01"), endsOn: toDateColumn("2094-12-31"), title: "방학" } });
    expect((await getBudgetSnapshot(NOW)).remainingSchoolDays).toBe(0);
    expect((await ask(sessions.get("a1")!)).status).toBe(429);
    await db.schoolClosure.delete({ where: { id: closure.id } });
    expect((await getBudgetSnapshot(NOW)).remainingSchoolDays).toBe(DAYS);
    expect(await drain(await ask(sessions.get("a1")!))).toBe(200);
  });
});

describe("getBudgetSnapshot", () => {
  it("이번 달 사용액·남은 수업일·오늘 상한·오늘 사용액·차단 상태를 돌려준다", async () => {
    await seedUsage("2094-11-30", 50); // 지난달은 세지 않는다
    await seedUsage("2094-12-01", 21);
    await seedUsage("2094-12-02", 1.5);
    const snapshot = await getBudgetSnapshot(NOW);
    expect(snapshot).toMatchObject({ month: MONTH, budgetUsd: 90, budgetStoppedMonth: null, budgetWarnedMonth: null, remainingSchoolDays: DAYS, todaySpentUsd: 1.5, todayRequestCount: 1 });
    expect(snapshot.monthSpentUsd).toBeCloseTo(22.5, 6);
    expect(snapshot.todayCapUsd).toBeCloseTo((90 - 21) / DAYS, 6); // 오늘 쓴 만큼은 분자에서 빼지 않는다
    await db.aiGlobal.create({ data: { id: 1, budgetStoppedMonth: toDateColumn(MONTH), budgetWarnedMonth: toDateColumn(MONTH) } });
    expect(await getBudgetSnapshot(NOW)).toMatchObject({ budgetStoppedMonth: MONTH, budgetWarnedMonth: MONTH });
  });

  it("메시지·스레드를 지워도 사용량은 줄지 않는다", async () => {
    await drain(await ask(sessions.get("a1")!));
    const before = await getBudgetSnapshot(NOW);
    expect(before.monthSpentUsd).toBeCloseTo(CALL_COST, 6);
    await db.aiMessage.deleteMany();
    await db.aiThread.deleteMany();
    expect(await getBudgetSnapshot(NOW)).toEqual(before);
  });
});

describe("80%·100% 알림과 자동 OFF", () => {
  let owner: { id: string };
  let aiTeacher: { id: string };
  let plainTeacher: { id: string };
  let disabledOwner: { id: string };
  let extraCourses: string[] = [];
  const settle = (cost: number, at = NOW) => db.$transaction((tx) => settleUsage(tx, at, cost));
  const notifications = () => db.notification.findMany({ where: { kind: "ai_budget" }, orderBy: { createdAt: "asc" } });

  beforeEach(async () => {
    // world.teacherA는 owner이고 강좌 A의 AI가 켜져 있다(owner이면서 AI 교사 = 한 건).
    owner = world.teacherA;
    aiTeacher = await makeTeacher({ role: "teacher" });
    plainTeacher = world.teacherB; // AI를 켜지 않은 강좌만 있다
    disabledOwner = await makeTeacher({ role: "owner", disabledAt: new Date() });
    const courseOfAiTeacher = await makeCourse({ teacher: aiTeacher, year: world.year });
    await db.aiSettings.create({ data: { courseId: courseOfAiTeacher.id, enabled: true } });
    const offCourse = await makeCourse({ teacher: plainTeacher, year: world.year });
    await db.aiSettings.create({ data: { courseId: offCourse.id, enabled: false } });
    extraCourses = [courseOfAiTeacher.id, offCourse.id];
  });
  afterEach(async () => {
    await db.course.deleteMany({ where: { id: { in: extraCourses } } });
    await db.teacher.deleteMany({ where: { id: { in: [aiTeacher.id, disabledOwner.id] } } });
    await db.notification.deleteMany();
  });

  it("80%에 닿으면 수신자 합집합(활성 owner + AI 켠 강좌 교사)에게 한 건씩, 개인 알림으로 간다", async () => {
    await seedUsage("2094-12-01", 71.9995);
    await settle(0.001);
    const rows = await notifications();
    expect(rows.map((n) => n.teacherId).sort()).toEqual([owner.id, aiTeacher.id].sort());
    expect(rows.every((n) => n.courseId === null && n.studentId === null)).toBe(true);
    expect(rows[0].body).toContain("80%");
    expect((await getBudgetSnapshot(NOW)).budgetWarnedMonth).toBe(MONTH);
    expect((await getBudgetSnapshot(NOW)).budgetStoppedMonth).toBeNull();
    // 같은 달에 더 써도 80% 알림은 다시 가지 않는다
    await settle(0.5);
    expect(await notifications()).toHaveLength(2);
  });

  it("실제 질문 호출이 80%를 넘기면 같은 방식으로 알린다", async () => {
    await seedUsage("2094-12-01", 71.9999);
    expect(await drain(await ask(sessions.get("a1")!))).toBe(200);
    expect(await notifications()).toHaveLength(2);
  });

  it("동시에 여러 호출이 80%를 넘어도 알림은 수신자당 한 번이다", async () => {
    await seedUsage("2094-12-01", 71.9995);
    await Promise.all(Array.from({ length: 6 }, () => settle(0.001)));
    expect(await notifications()).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: "ai.budget.warn" } })).toBe(1);
  });

  it("100%에 닿으면 이번 달을 차단하고 80% 표지도 정하며, 80%와 다른 문구를 한 번만 보낸다(동시 호출 포함)", async () => {
    await seedUsage("2094-12-01", 89.9995);
    await Promise.all(Array.from({ length: 6 }, () => settle(0.001)));
    const snapshot = await getBudgetSnapshot(NOW);
    expect(snapshot).toMatchObject({ budgetStoppedMonth: MONTH, budgetWarnedMonth: MONTH });
    const rows = await notifications();
    expect(rows).toHaveLength(2); // 80%를 건너뛰었으므로 80% 알림은 없다
    expect(rows.map((n) => n.teacherId).sort()).toEqual([owner.id, aiTeacher.id].sort());
    expect(rows[0].body).toContain("껐습니다");
    expect(rows[0].body).not.toContain("80%");
    expect(await db.auditLog.count({ where: { action: "ai.budget.stop" } })).toBe(1);
    expect((await db.aiGlobal.findUniqueOrThrow({ where: { id: 1 } })).enabled).toBe(true); // owner 스위치는 건드리지 않는다
  });

  it("80%를 먼저 보낸 뒤 100%에 닿으면 문구가 다른 알림이 한 번 더 간다", async () => {
    await seedUsage("2094-12-01", 72.5);
    await settle(0.001);
    await seedUsage("2094-12-01", 89.9999);
    await settle(0.01);
    const rows = await notifications();
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((n) => n.body)).size).toBe(2);
  });

  it("자동 OFF 뒤에는 403 ai_disabled이고, 다음 달 1일(KST)에 저절로 다시 켜진다", async () => {
    await seedUsage("2094-12-01", 89.9999);
    await settle(0.01);
    const denied = await ask(sessions.get("a1")!);
    expect(denied.status).toBe(403);
    expect(await errorCode(denied)).toBe("ai_disabled");
    expect(requests).toHaveLength(0);
    // 12월 31일 23:59 KST까지는 꺼져 있고 1월 1일 00:00 KST(= 12/31 15:00Z)부터 켜진다
    vi.setSystemTime(new Date("2094-12-31T14:59:00Z"));
    expect((await ask((await createSession({ studentId: world.studentA1.id })).token)).status).toBe(403);
    vi.setSystemTime(new Date("2094-12-31T15:00:00Z"));
    expect(await drain(await ask((await createSession({ studentId: world.studentA1.id })).token))).toBe(200);
  });

  it("owner가 수동으로 끈 것은 다음 달에도 유지된다(자동 재개와 별개 열)", async () => {
    await db.aiGlobal.create({ data: { id: 1, enabled: false } });
    await seedUsage("2094-12-01", 89.9999);
    await settle(0.01);
    expect((await db.aiGlobal.findUniqueOrThrow({ where: { id: 1 } })).enabled).toBe(false);
    vi.setSystemTime(new Date("2095-01-12T03:00:00Z"));
    const res = await ask((await createSession({ studentId: world.studentA1.id })).token);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("ai_disabled");
  });

  it("다음 달에는 새 달 합계로 다시 80%·100%를 센다", async () => {
    await seedUsage("2094-12-01", 89.9999);
    await settle(0.01);
    expect(await notifications()).toHaveLength(2);
    const january = new Date("2095-01-12T03:00:00Z");
    await seedUsage("2095-01-05", 72.5);
    await settle(0.001, january);
    expect(await notifications()).toHaveLength(4);
    expect((await getBudgetSnapshot(january)).budgetWarnedMonth).toBe("2095-01-01");
  });

  it("사용량이 오늘 날짜로 쌓이고(KST 자정 경계) 달이 바뀌면 이번 달 합계에서 빠진다", async () => {
    await settle(0.5, new Date("2094-12-31T14:59:00Z")); // 12/31 23:59 KST
    await settle(0.25, new Date("2094-12-31T15:00:00Z")); // 1/1 00:00 KST
    const rows = await db.aiUsageDaily.findMany({ orderBy: { onDate: "asc" } });
    expect(rows.map((r) => [r.onDate.toISOString().slice(0, 10), Number(r.costUsd)])).toEqual([
      ["2094-12-31", 0.5],
      ["2095-01-01", 0.25],
    ]);
    expect((await getBudgetSnapshot(new Date("2095-01-01T15:00:00Z"))).monthSpentUsd).toBeCloseTo(0.25, 6);
    expect(today(new Date("2094-12-31T15:00:00Z"))).toBe("2095-01-01");
  });
});

// 4단계 관문(이슈 154): 선과 정확히 같은 값. 80% = $72, 100% = $90(월 예산 기본값), 일일 상한 = 남은 예산 ÷ 남은 수업일(휴업일 반영).
describe("경계값", () => {
  const settle = (cost: number) => db.$transaction((tx) => settleUsage(tx, NOW, cost));
  const flags = async () => {
    const { budgetWarnedMonth, budgetStoppedMonth } = await getBudgetSnapshot(NOW);
    return [budgetWarnedMonth, budgetStoppedMonth];
  };

  it.each([
    ["80%에 1마이크로달러 모자람: 알림 없음", 71.999998, [null, null]],
    ["정확히 80%: 경고", 71.999999, [MONTH, null]],
    ["100%에 1마이크로달러 모자람: 경고만", 89.999998, [MONTH, null]],
    ["정확히 100%: 차단", 89.999999, [MONTH, MONTH]],
  ] as const)("%s", async (_name, before, expected) => {
    await seedUsage("2094-12-01", before);
    await settle(0.000001);
    expect(await flags()).toEqual(expected);
  });

  it("휴업일을 뺀 남은 수업일로 오늘 상한을 나누고, 상한과 같은 호출까지만 통과한다", async () => {
    await seedUsage("2094-12-01", 21);
    await db.schoolClosure.create({ data: { schoolYearId: world.year.id, startsOn: toDateColumn("2094-12-27"), endsOn: toDateColumn("2094-12-31"), title: "방학" } });
    const snapshot = await getBudgetSnapshot(NOW);
    expect(snapshot.remainingSchoolDays).toBe(DAYS - 5);
    expect(snapshot.todayCapUsd).toBeCloseTo((90 - 21) / (DAYS - 5), 9);
    const context = { studentId: world.studentA1.id, courseId: courseA, now: NOW };
    await expect(reserveAiCall({ ...context, estimatedCostUsd: snapshot.todayCapUsd + 0.000001 })).rejects.toMatchObject({ status: 429, code: "ai_daily_cap" });
    (await reserveAiCall({ ...context, estimatedCostUsd: snapshot.todayCapUsd })).release();
  });

  it("예산 조회 중에 기록되고 풀린 호출도 하루 상한에 잡힌다(예약은 조회 전에 읽는다)", async () => {
    const context = { studentId: world.studentA1.id, courseId: courseA, now: NOW };
    const cap = (await getBudgetSnapshot(NOW)).todayCapUsd;
    // 오늘 사용액을 읽은 직후, 진행 중이던 호출이 비용을 기록하고 예약을 푼다.
    const during = async (check: () => Promise<unknown>) => {
      const first = await reserveAiCall({ ...context, estimatedCostUsd: cap * 0.999999 });
      const read = db.aiUsageDaily.findUnique.bind(db.aiUsageDaily);
      const spy = vi.spyOn(db.aiUsageDaily, "findUnique").mockImplementationOnce(((args: Parameters<typeof read>[0]) =>
        (async () => {
          const row = await read(args);
          await db.$transaction((tx) => settleUsage(tx, NOW, cap * 0.999999));
          first.release();
          return row;
        })()) as never);
      try {
        return await check();
      } finally {
        spy.mockRestore();
        first.release();
        await db.aiUsageDaily.deleteMany();
      }
    };
    await expect(during(() => reserveAiCall({ ...context, estimatedCostUsd: cap / 2 }))).rejects.toMatchObject({ status: 429, code: "ai_daily_cap" });
    expect(await during(() => getAiQuota(context, NOW))).toMatchObject({ blocked: "daily_cap" });
  });
});
