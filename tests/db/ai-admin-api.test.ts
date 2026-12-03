import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as globalGet, PUT as globalPut } from "@/app/api/admin/ai/global/route";
import { GET as settingsGet, PUT as settingsPut } from "@/app/api/admin/courses/[courseId]/ai/settings/route";
import { GET as threadGet } from "@/app/api/admin/courses/[courseId]/ai/threads/[threadId]/route";
import { GET as threadsGet } from "@/app/api/admin/courses/[courseId]/ai/threads/route";
import { db } from "@/lib/db";
import { toDateColumn } from "@/lib/time";
import { AI_EXTRA_PROMPT_MAX_CHARS } from "@/modules/ai/constants";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { expectOtherTeacherForbidden, type IsolationRoute } from "./support/isolation";
import { resetDb } from "./support/reset";

// 이슈 #151 / ADR 0024 6절: 교사 AI 설정·기록과 owner 전체 설정의 권한 표, 입력 검사, 기록 범위.
// 시계는 2094-12-02(목) 12:00 KST로 고정한다(makeSchoolYear의 학년도 2094-03-02~2095-02-28 안, 이번 달 남은 수업일 22일).
const NOW = new Date("2094-12-02T03:00:00Z");
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let owner: { id: string }; // 강좌 cA의 소유 교사이면서 owner
let other: { id: string }; // 강좌 cB의 소유 교사(일반)
let cA: { id: string };
let cA2: { id: string };
let cB: { id: string };
let cRo: { id: string };
let sessionOwner: string;
let sessionOther: string;
let sessionStudent: string;
let threadA: string;
let threadA2: string;
let threadB: string;

const settingsPath = (courseId: string) => `/api/admin/courses/${courseId}/ai/settings`;
const threadsPath = (courseId: string) => `/api/admin/courses/${courseId}/ai/threads`;
const getSettings = (courseId: string, as: string | undefined) => call(settingsGet, "GET", settingsPath(courseId), { as, params: { courseId } });
const putSettings = (courseId: string, as: string | undefined, body: unknown) => call(settingsPut, "PUT", settingsPath(courseId), { as, params: { courseId }, body });
const getThreads = (courseId: string, as: string | undefined, query = "") => call(threadsGet, "GET", threadsPath(courseId), { as, params: { courseId }, query });
const getThread = (courseId: string, threadId: string, as: string | undefined) => call(threadGet, "GET", `${threadsPath(courseId)}/${threadId}`, { as, params: { courseId, threadId } });
const getGlobal = (as: string | undefined) => call(globalGet, "GET", "/api/admin/ai/global", { as });
const putGlobal = (as: string | undefined, body: unknown) => call(globalPut, "PUT", "/api/admin/ai/global", { as, body });

async function seedThread(courseId: string, studentId: string, question: string, createdAt: Date): Promise<string> {
  const thread = await db.aiThread.create({ data: { courseId, studentId, createdAt } });
  const base = { threadId: thread.id, courseId, studentId };
  await db.aiMessage.create({ data: { ...base, role: "user", content: question, createdAt } });
  await db.aiMessage.create({ data: { ...base, role: "assistant", content: `답: ${question}`, inputTokens: 100, outputTokens: 50, costUsd: "0.000123", createdAt: new Date(createdAt.getTime() + 1000) } });
  return thread.id;
}

beforeAll(async () => {
  await resetDb();
  owner = await makeTeacher({ role: "owner" });
  other = await makeTeacher({ role: "teacher" });
  const year = await makeSchoolYear();
  const oldYear = await makeSchoolYear({ year: 2093, readOnly: true });
  cA = await makeCourse({ teacher: owner, year });
  cA2 = await makeCourse({ teacher: owner, year });
  cB = await makeCourse({ teacher: other, year });
  cRo = await makeCourse({ teacher: owner, year: oldYear });
  const sA = await makeStudent({ course: cA, number: 7, name: "가학생" });
  const sA2 = await makeStudent({ course: cA2, number: 3, name: "나학생" });
  const sB = await makeStudent({ course: cB, number: 5, name: "다학생" });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sessionOwner = (await createSession({ teacherId: owner.id })).token;
  sessionOther = (await createSession({ teacherId: other.id })).token;
  sessionStudent = (await createSession({ studentId: sA.id })).token;
  threadA = await seedThread(cA.id, sA.id, "첫 질문입니다", new Date("2094-12-01T01:00:00Z"));
  threadA2 = await seedThread(cA2.id, sA2.id, "다른 강좌 질문", new Date("2094-12-01T02:00:00Z"));
  threadB = await seedThread(cB.id, sB.id, "남의 강좌 질문", new Date("2094-12-01T03:00:00Z"));
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  vi.setSystemTime(NOW);
  await db.aiSettings.deleteMany();
  await db.aiGlobal.deleteMany();
  await db.auditLog.deleteMany({ where: { action: { startsWith: "ai." } } });
});
afterEach(() => {
  cookie.token = undefined;
});

describe("권한 표: 강좌 설정·기록", () => {
  it("다른 교사는 모든 AI 설정·기록 라우트가 403이고 DB가 바뀌지 않는다(소유 교사는 403이 아님)", async () => {
    const routes: IsolationRoute[] = [
      { name: "GET settings", handler: settingsGet, method: "GET", path: settingsPath(cA.id), params: { courseId: cA.id } },
      { name: "PUT settings", handler: settingsPut, method: "PUT", path: settingsPath(cA.id), params: { courseId: cA.id }, body: { enabled: true, extraPrompt: "존댓말" } },
      { name: "GET threads", handler: threadsGet, method: "GET", path: threadsPath(cA.id), params: { courseId: cA.id } },
      { name: "GET thread", handler: threadGet, method: "GET", path: `${threadsPath(cA.id)}/${threadA}`, params: { courseId: cA.id, threadId: threadA } },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sessionOther, teacherId: other.id, ownerSession: sessionOwner });
  });

  it("owner도 다른 교사의 강좌 설정·기록은 403이다", async () => {
    expect((await getSettings(cB.id, sessionOwner)).status).toBe(403);
    expect((await putSettings(cB.id, sessionOwner, { enabled: true, extraPrompt: "" })).status).toBe(403);
    expect((await getThreads(cB.id, sessionOwner)).status).toBe(403);
    expect((await getThread(cB.id, threadB, sessionOwner)).status).toBe(403);
    expect(await db.aiSettings.count({ where: { courseId: cB.id } })).toBe(0);
  });

  it("무세션 401, 학생 세션 403", async () => {
    for (const [as, status] of [[undefined, 401], [sessionStudent, 403]] as const) {
      expect((await getSettings(cA.id, as)).status).toBe(status);
      expect((await putSettings(cA.id, as, { enabled: true, extraPrompt: "" })).status).toBe(status);
      expect((await getThreads(cA.id, as)).status).toBe(status);
      expect((await getThread(cA.id, threadA, as)).status).toBe(status);
    }
    expect(await db.aiSettings.count()).toBe(0);
  });

  it("소유 교사는 200이다", async () => {
    expect((await getSettings(cA.id, sessionOwner)).status).toBe(200);
    expect((await getSettings(cB.id, sessionOther)).status).toBe(200);
    expect((await getThreads(cB.id, sessionOther)).status).toBe(200);
  });
});

describe("강좌 AI 설정", () => {
  it("행이 없으면 꺼짐·빈 지침이고 학생 한도는 학교 설정 값을 읽기 전용으로 준다", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "12");
    const body = await json(await getSettings(cA.id, sessionOwner));
    vi.unstubAllEnvs();
    expect(body).toMatchObject({ enabled: false, extraPrompt: "", extraPromptMax: AI_EXTRA_PROMPT_MAX_CHARS, studentDailyLimit: 12, schoolEnabled: true });
  });

  it("저장하면 행이 만들어지고 다시 저장하면 덮어쓰며 감사 기록에는 지침 본문이 없다", async () => {
    const first = await putSettings(cA.id, sessionOwner, { enabled: true, extraPrompt: "  존댓말을 쓴다  " });
    expect(first.status).toBe(200);
    expect(await json(first)).toMatchObject({ enabled: true, extraPrompt: "존댓말을 쓴다" });
    expect((await putSettings(cA.id, sessionOwner, { enabled: false, extraPrompt: "" })).status).toBe(200);
    expect(await db.aiSettings.findUnique({ where: { courseId: cA.id } })).toMatchObject({ enabled: false, extraPrompt: "" });
    const audit = await db.auditLog.findMany({ where: { action: "ai.settings" }, orderBy: { createdAt: "asc" } });
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ courseId: cA.id, actorType: "teacher", actorId: owner.id });
    expect(JSON.stringify(audit)).not.toContain("존댓말");
  });

  it("추가 지침은 2000자까지(코드 포인트 기준) 저장되고 2001자는 400이다", async () => {
    expect((await putSettings(cA.id, sessionOwner, { enabled: true, extraPrompt: "가".repeat(AI_EXTRA_PROMPT_MAX_CHARS) })).status).toBe(200);
    expect((await putSettings(cA.id, sessionOwner, { enabled: true, extraPrompt: "😀".repeat(AI_EXTRA_PROMPT_MAX_CHARS) })).status).toBe(200);
    const tooLong = await putSettings(cA.id, sessionOwner, { enabled: true, extraPrompt: "가".repeat(AI_EXTRA_PROMPT_MAX_CHARS + 1) });
    expect(tooLong.status).toBe(400);
    expect(await errorCode(tooLong)).toBe("invalid_request");
    expect((await db.aiSettings.findUniqueOrThrow({ where: { courseId: cA.id } })).extraPrompt).toBe("😀".repeat(AI_EXTRA_PROMPT_MAX_CHARS));
  });

  it("형식이 틀리면 400이다(알 수 없는 키·불리언 아님·글자 아님·제어 문자)", async () => {
    for (const body of [
      { enabled: true },
      { extraPrompt: "" },
      { enabled: "true", extraPrompt: "" },
      { enabled: true, extraPrompt: 5 },
      { enabled: true, extraPrompt: "", dailyLimit: 99 },
      { enabled: true, extraPrompt: "a\u0000b" },
    ]) {
      expect((await putSettings(cA.id, sessionOwner, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await db.aiSettings.count()).toBe(0);
  });

  it("읽기 전용 학년도의 강좌는 쓰기가 409 read_only이고 읽기는 된다", async () => {
    const res = await putSettings(cRo.id, sessionOwner, { enabled: true, extraPrompt: "" });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    expect(await db.aiSettings.count({ where: { courseId: cRo.id } })).toBe(0);
    expect((await getSettings(cRo.id, sessionOwner)).status).toBe(200);
  });

  it("schoolEnabled는 owner 스위치와 이번 달 예산 차단을 모두 반영한다", async () => {
    await db.aiGlobal.create({ data: { id: 1, enabled: false } });
    expect((await json<{ schoolEnabled: boolean }>(await getSettings(cA.id, sessionOwner))).schoolEnabled).toBe(false);
    await db.aiGlobal.update({ where: { id: 1 }, data: { enabled: true, budgetStoppedMonth: toDateColumn("2094-12-01") } });
    expect((await json<{ schoolEnabled: boolean }>(await getSettings(cA.id, sessionOwner))).schoolEnabled).toBe(false);
    await db.aiGlobal.update({ where: { id: 1 }, data: { budgetStoppedMonth: toDateColumn("2094-11-01") } });
    expect((await json<{ schoolEnabled: boolean }>(await getSettings(cA.id, sessionOwner))).schoolEnabled).toBe(true);
  });
});

describe("내 강좌 질문 기록", () => {
  it("내 강좌 학생의 스레드만 보이고 다른 강좌의 것은 섞이지 않는다(같은 교사의 다른 강좌도 따로)", async () => {
    const body = await json<{ items: { id: string; studentNumber: number; studentName: string | null; preview: string; messageCount: number }[]; nextCursor: string | null }>(await getThreads(cA.id, sessionOwner));
    expect(body.items.map((t) => t.id)).toEqual([threadA]);
    expect(body.items[0]).toMatchObject({ studentNumber: 7, studentName: "가학생", preview: "첫 질문입니다", messageCount: 2 });
    expect(JSON.stringify(body)).not.toContain("0.000123"); // 비용·토큰은 내보내지 않는다
    expect((await json<{ items: { id: string }[] }>(await getThreads(cA2.id, sessionOwner))).items.map((t) => t.id)).toEqual([threadA2]);
  });

  it("키셋 페이지: 최근 것부터, limit·cursor로 이어 읽고 형식 오류는 400이다", async () => {
    const [s1, s2] = await Promise.all([makeStudent({ course: cA, number: 11 }), makeStudent({ course: cA, number: 12 })]);
    const t2 = await seedThread(cA.id, s1.id, "둘째", new Date("2094-12-01T05:00:00Z"));
    const t3 = await seedThread(cA.id, s2.id, "셋째", new Date("2094-12-01T05:00:00Z")); // 같은 시각: id로 순서를 정한다
    const page1 = await json<{ items: { id: string }[]; nextCursor: string | null }>(await getThreads(cA.id, sessionOwner, "?limit=2"));
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await json<{ items: { id: string }[]; nextCursor: string | null }>(await getThreads(cA.id, sessionOwner, `?limit=2&cursor=${page1.nextCursor}`));
    expect(page2.nextCursor).toBeNull();
    const ids = [...page1.items, ...page2.items].map((t) => t.id);
    expect(new Set(ids)).toEqual(new Set([threadA, t2, t3]));
    expect(ids).toHaveLength(3);
    expect(ids[2]).toBe(threadA); // 가장 오래된 것이 마지막
    for (const query of ["?limit=0", "?limit=51", "?limit=x", "?cursor=zzz"]) {
      expect((await getThreads(cA.id, sessionOwner, query)).status, query).toBe(400);
    }
  });

  it("대화 보기: 메시지는 오래된 것부터이고 비용·토큰이 없다. 다른 강좌의 스레드 id는 내 강좌 경로로도 403이다", async () => {
    const res = await getThread(cA.id, threadA, sessionOwner);
    expect(res.status).toBe(200);
    const { thread } = await json<{ thread: { id: string; messages: { role: string; content: string }[] } }>(res);
    expect(thread.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(thread.messages[0].content).toBe("첫 질문입니다");
    expect(JSON.stringify(thread)).not.toMatch(/costUsd|inputTokens|outputTokens/);
    expect((await getThread(cA.id, threadA2, sessionOwner)).status).toBe(403); // 같은 교사의 다른 강좌 스레드
    expect((await getThread(cA.id, threadB, sessionOwner)).status).toBe(403); // 남의 강좌 스레드
    expect((await getThread(cA.id, "not-a-uuid", sessionOwner)).status).toBe(403);
    expect((await getThread(cA.id, crypto.randomUUID(), sessionOwner)).status).toBe(403);
  });
});

describe("owner 전체 설정(admin/ai/global)", () => {
  it("owner만 읽고 쓴다: 일반 교사·학생 403, 무세션 401", async () => {
    expect((await getGlobal(sessionOwner)).status).toBe(200);
    for (const [as, status] of [[sessionOther, 403], [sessionStudent, 403], [undefined, 401]] as const) {
      expect((await getGlobal(as)).status).toBe(status);
      expect((await putGlobal(as, { enabled: false })).status).toBe(status);
    }
    expect(await db.aiGlobal.count()).toBe(0);
  });

  it("행이 없으면 켜짐이고 예산 값(사용액·남은 수업일·오늘 상한·오늘 사용액)을 함께 준다", async () => {
    vi.stubEnv("AI_MONTHLY_BUDGET_USD", "90");
    await db.aiUsageDaily.create({ data: { onDate: toDateColumn("2094-12-01"), costUsd: "10", requestCount: 5 } });
    await db.aiUsageDaily.create({ data: { onDate: toDateColumn("2094-12-02"), costUsd: "1.5", requestCount: 3 } });
    const body = await json<{ enabled: boolean; stoppedByBudget: boolean; active: boolean; budget: Record<string, unknown> }>(await getGlobal(sessionOwner));
    vi.unstubAllEnvs();
    await db.aiUsageDaily.deleteMany();
    expect(body).toMatchObject({ enabled: true, stoppedByBudget: false, active: true });
    expect(body.budget).toMatchObject({ month: "2094-12-01", budgetUsd: 90, monthSpentUsd: 11.5, budgetStoppedMonth: null, remainingSchoolDays: 22, todaySpentUsd: 1.5, todayRequestCount: 3 });
    expect(body.budget.todayCapUsd).toBeCloseTo(80 / 22, 6);
  });

  it("끄기·켜기는 감사 기록(ai.global)을 남기고, 예산 차단과 owner 끄기는 따로 보인다", async () => {
    const off = await putGlobal(sessionOwner, { enabled: false });
    expect(off.status).toBe(200);
    expect(await json(off)).toMatchObject({ enabled: false, stoppedByBudget: false, active: false });
    expect(await db.auditLog.count({ where: { action: "ai.global", courseId: null, actorId: owner.id } })).toBe(1);

    // 예산 소진 차단이 걸려도 owner 스위치는 그대로이고, 켜도 이번 달 차단은 풀리지 않는다
    await db.aiGlobal.update({ where: { id: 1 }, data: { budgetStoppedMonth: toDateColumn("2094-12-01") } });
    const on = await json(await putGlobal(sessionOwner, { enabled: true }));
    expect(on).toMatchObject({ enabled: true, stoppedByBudget: true, active: false, budget: { budgetStoppedMonth: "2094-12-01" } });
    expect(await db.aiGlobal.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ enabled: true });
  });

  it("본문이 틀리면 400이다(월 예산·학생 한도는 바꿀 수 없다)", async () => {
    for (const body of [{}, { enabled: "no" }, { enabled: true, monthlyBudgetUsd: 1000 }, { enabled: true, dailyLimit: 99 }]) {
      expect((await putGlobal(sessionOwner, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await db.aiGlobal.count()).toBe(0);
  });
});
