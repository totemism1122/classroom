import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as askRoute from "@/app/api/courses/[courseId]/ai/ask/route";
import * as mineRoute from "@/app/api/courses/[courseId]/ai/threads/mine/route";
import { db } from "@/lib/db";
import { toDateColumn, today } from "@/lib/time";
import { AI_MAX_OUTPUT_TOKENS, AI_MODEL } from "@/modules/ai/constants";
import { AiNotBilledError, connectGuardedFetch, createAnthropicClient, type AiClient, type AiRequest, type AiStreamEvent } from "@/modules/ai/client";
import { costUsd, estimateMaxCostUsd } from "@/modules/ai/pricing";
import { parseAskInput, prepareAsk } from "@/modules/ai/service";
import { createSession } from "@/modules/auth/session";
import { errorCode, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// AI 질문(이슈 #149, ADR 0004·0024): 실제 DB와 라우트 핸들러, 가짜 Anthropic 클라이언트. 실제 API는 부르지 않는다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const seam = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock("@/modules/ai/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/ai/client")>();
  return { ...actual, getAiClient: () => seam.client };
});

// 2094-12-02(목) 12:00 KST. makeWorld의 학년도(2094-03-02~2095-02-28) 안이고 이번 달 남은 수업일은 22일이다(12월 2일부터 31일까지의 월~금).
const NOW = new Date("2094-12-02T03:00:00Z");
const call = routeCaller((token) => (cookie.token = token));

type Script = { events: AiStreamEvent[]; failAfter?: Error };
const USAGE = { inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 500, cacheReadTokens: 2000 };
const OK_SCRIPT: Script = {
  events: [
    { type: "usage", usage: { ...USAGE, outputTokens: 1 } },
    { type: "text", text: "맞는 부분은 " },
    { type: "text", text: "양변에 같은 수를 더한 것입니다." },
    { type: "usage", usage: USAGE },
    { type: "end" },
  ],
};
const requests: AiRequest[] = [];
const fakeClient = (script: Script): AiClient => ({
  async *stream(request) {
    requests.push(request);
    for (const event of script.events) yield event;
    if (script.failAfter) throw script.failAfter;
  },
});

let world: World;
let courseA: string;
let tokenA1: string;
let tokenA2: string;
let tokenB1: string;
let tokenTeacherA: string;
let problem: string;
let hidden: string;
let foreign: string;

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
  // 일일 전체 상한이 학년도·수업일에 달려 있으므로(ADR 0024 4절) 시계를 학년도 안의 평일(KST 낮)로 고정한다.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  cookie.token = undefined;
  requests.length = 0;
  seam.client = fakeClient(OK_SCRIPT);
  await resetRuntime();
  tokenTeacherA = (await createSession({ teacherId: world.teacherA.id })).token;
  tokenA1 = (await createSession({ studentId: world.studentA1.id })).token;
  tokenA2 = (await createSession({ studentId: world.studentA2.id })).token;
  tokenB1 = (await createSession({ studentId: world.studentB1.id })).token;
  const unitA = await db.unit.create({ data: { courseId: courseA, chapter: "1", section: "1-1", title: "단원 A", sort: 1 } });
  const unitB = await db.unit.create({ data: { courseId: world.courseB.id, chapter: "1", section: "1-1", title: "단원 B", sort: 1 } });
  problem = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "x + 1 = 3일 때 x를 구하시오.", published: true } })).id;
  hidden = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "비공개 문항", published: false } })).id;
  foreign = (await db.problem.create({ data: { unitId: unitB.id, difficulty: "low", bodyMd: "남의 강좌 문항", published: true } })).id;
  await db.aiSettings.create({ data: { courseId: courseA, enabled: true, extraPrompt: "반말을 쓰지 않는다" } });
});

type Opts = { as?: string; body?: unknown; type?: string | null; origin?: string };
const ask = (body: unknown, opts: Opts = {}) =>
  call(askRoute.POST, "POST", `/api/courses/${courseA}/ai/ask`, { as: tokenA1, body, params: { courseId: courseA }, ...opts });
const mine = (opts: { as?: string; query?: string } = {}) =>
  call(mineRoute.GET, "GET", `/api/courses/${courseA}/ai/threads/mine`, { as: tokenA1, params: { courseId: courseA }, ...opts });
const events = async (res: Response) =>
  (await res.text())
    .split("\n\n")
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => JSON.parse(chunk.slice(6)) as { type: string; [key: string]: unknown });
const threadOf = (seen: Record<string, unknown>[]) => seen.find((e) => typeof e.threadId === "string")?.threadId as string | undefined;
// 기록은 스트림이 끝날 때 남고 그때까지 예약이 한도를 잡는다. 상태만 보고 넘어가면 기록 전에 다음 단언이나 다음 시험이 돈다(이슈 186).
const finished = async (res: Response) => (await res.text(), res.status);
const usageRows = () => db.aiUsageDaily.findMany();
const q = (extra: Record<string, unknown> = {}) => ({ message: "어디서 시작해요?", problemId: problem, ...extra });

describe("질문과 기록", () => {
  it("스트리밍으로 답하고 스레드·질문·답·토큰·비용·일일 사용량을 한 번에 기록한다", async () => {
    const res = await ask(q({ work: "x = 3 - 1" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const seen = await events(res);
    expect(seen.map((e) => e.type)).toEqual(["text", "text", "done"]);
    expect(seen.filter((e) => e.type === "text").map((e) => e.text).join("")).toBe("맞는 부분은 양변에 같은 수를 더한 것입니다.");

    const threads = await db.aiThread.findMany();
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: threadOf(seen), courseId: courseA, studentId: world.studentA1.id, problemId: problem, entryId: null });
    const messages = await db.aiMessage.findMany({ orderBy: { createdAt: "asc" } });
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ content: "어디서 시작해요?", inputTokens: 0, outputTokens: 0, studentId: world.studentA1.id, courseId: courseA });
    expect(Number(messages[0].costUsd)).toBe(0);
    const expected = costUsd(USAGE);
    expect(messages[1]).toMatchObject({ content: "맞는 부분은 양변에 같은 수를 더한 것입니다.", inputTokens: 3500, outputTokens: 200 });
    expect(Number(messages[1].costUsd)).toBeCloseTo(expected, 6);
    const [daily] = await usageRows();
    expect(daily.onDate).toEqual(toDateColumn(today(new Date())));
    expect(Number(daily.costUsd)).toBeCloseTo(expected, 6);
    expect(daily.requestCount).toBe(1);
  });

  it("이어 묻기: 마지막 메시지 시각이 지금보다 뒤여도(시계 오차) 새 질문·답이 그 뒤 순서로 기록된다", async () => {
    const threadId = threadOf(await events(await ask(q())))!;
    const ahead = new Date(NOW.getTime() + 3_600_000);
    await db.aiMessage.updateMany({ where: { threadId, role: "user" }, data: { createdAt: ahead } });
    await db.aiMessage.updateMany({ where: { threadId, role: "assistant" }, data: { createdAt: new Date(ahead.getTime() + 1) } });
    await (await ask({ threadId, message: "다음 질문" })).text();
    const rows = await db.aiMessage.findMany({ where: { threadId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const fresh = rows.filter((m) => m.createdAt.getTime() > ahead.getTime() + 1);
    expect(fresh.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(fresh[0].content).toBe("다음 질문");
    expect(fresh[0].createdAt.getTime()).toBeGreaterThan(ahead.getTime() + 1);
    expect(fresh[1].createdAt.getTime()).toBeGreaterThan(fresh[0].createdAt.getTime());
    const shown = (await (await mine()).json()) as { threads: { messages: { role: string; content: string }[] }[] };
    expect(shown.threads[0].messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(shown.threads[0].messages[2].content).toBe("다음 질문");
  });

  it("같은 날 두 번째 호출은 같은 날짜 행에 더해진다", async () => {
    await (await ask(q())).text();
    await (await ask(q())).text();
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].requestCount).toBe(2);
    expect(Number(rows[0].costUsd)).toBeCloseTo(costUsd(USAGE) * 2, 6);
  });

  it("모델에는 고정 지침 + 교사 지침(캐시 표시), 문항·풀이·질문이 가고 학생 이름·번호·id는 가지 않는다", async () => {
    await (await ask(q({ work: "x = 3 - 1" }))).text();
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.system).toHaveLength(2);
    expect(request.system[1].text).toContain("반말을 쓰지 않는다");
    expect(request.system[1].cache_control).toEqual({ type: "ephemeral" });
    const last = request.messages[request.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("x + 1 = 3일 때 x를 구하시오.");
    expect(last.content).toContain("x = 3 - 1");
    expect(last.content).toContain("어디서 시작해요?");
    const wire = JSON.stringify(request);
    for (const secret of [world.studentA1.name, world.studentA2.name, world.studentA1.id, world.teacherA.id]) {
      expect(wire).not.toContain(secret);
    }
    expect(request.maxTokens).toBeGreaterThan(0);
  });

  it("스레드를 이어 가면 최근 4턴(8개)만 프롬프트에 들어가고 문항은 스레드의 것이다", async () => {
    const first = await events(await ask(q({ message: "질문0" })));
    const threadId = threadOf(first)!;
    for (let i = 1; i <= 5; i++) await (await ask({ threadId, message: `질문${i}` })).text();
    const last = requests[requests.length - 1];
    // 6번째 호출: 앞선 5턴 중 최근 4턴(질문1~4와 그 답) + 이번 질문
    expect(last.messages).toHaveLength(9);
    expect(last.messages[0].content).toBe("질문1");
    expect(last.messages[8].content).toContain("[문항]");
    expect(last.messages[8].content).toContain("x + 1 = 3");
    expect(await db.aiThread.count()).toBe(1);
    expect(await db.aiMessage.count()).toBe(12);
  });
});

describe("권한", () => {
  it("무세션 401, 교사 세션 403, 다른 강좌 학생 403: 기록은 생기지 않는다", async () => {
    expect((await ask(q(), { as: undefined })).status).toBe(401);
    expect((await ask(q(), { as: tokenTeacherA })).status).toBe(403);
    expect((await ask(q(), { as: tokenB1 })).status).toBe(403);
    expect(await db.aiMessage.count()).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("다른 출처 403, JSON이 아니면 415, 알 수 없는 항목·빈 질문·긴 질문·문항과 스레드 동시 지정은 400", async () => {
    expect((await ask(q(), { origin: "https://evil.test" })).status).toBe(403);
    expect((await ask(q(), { type: "text/plain" })).status).toBe(415);
    for (const body of [q({ extra: 1 }), q({ message: "  " }), q({ message: "가".repeat(1001) }), q({ threadId: "11111111-1111-1111-1111-111111111111" }), { message: "질문" }, q({ problemId: "abc" })]) {
      expect((await ask(body)).status).toBe(400);
    }
    expect(requests).toHaveLength(0);
  });

  it("다른 강좌·비공개·없는 문항은 모두 같은 403이다", async () => {
    for (const id of [foreign, hidden, "11111111-1111-1111-1111-111111111111"]) {
      const res = await ask(q({ problemId: id }));
      expect(res.status).toBe(403);
    }
    expect(requests).toHaveLength(0);
  });

  it("다른 학생의 스레드를 이어 갈 수 없다(403). 없는 스레드도 같다", async () => {
    const threadId = threadOf(await events(await ask(q())))!;
    const res = await ask({ threadId, message: "내 질문" }, { as: tokenA2 });
    expect(res.status).toBe(403);
    expect((await ask({ threadId: "11111111-1111-1111-1111-111111111111", message: "x" })).status).toBe(403);
    expect(await db.aiMessage.count()).toBe(2);
  });
});

describe("꺼짐·시간·한도", () => {
  it("강좌 설정이 없거나 꺼져 있으면 403 ai_disabled이고 API를 부르지 않는다", async () => {
    await db.aiSettings.update({ where: { courseId: courseA }, data: { enabled: false } });
    const res = await ask(q());
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("ai_disabled");
    await db.aiSettings.delete({ where: { courseId: courseA } });
    expect(await errorCode(await ask(q()))).toBe("ai_disabled");
    expect(requests).toHaveLength(0);
  });

  it("학교 전체 AI가 꺼졌거나 이번 달 예산으로 멈췄으면 403 ai_disabled이다(다음 달이면 다시 켜진다)", async () => {
    await db.aiGlobal.create({ data: { id: 1, enabled: false } });
    expect(await errorCode(await ask(q()))).toBe("ai_disabled");
    const thisMonth = toDateColumn(`${today(new Date()).slice(0, 7)}-01`);
    await db.aiGlobal.update({ where: { id: 1 }, data: { enabled: true, budgetStoppedMonth: thisMonth } });
    expect(await errorCode(await ask(q()))).toBe("ai_disabled");
    await db.aiGlobal.update({ where: { id: 1 }, data: { budgetStoppedMonth: toDateColumn("2020-01-01") } });
    expect(await finished(await ask(q()))).toBe(200);
  });

  it("AI 탭이 닫혀 있으면 423 closed이고 API를 부르지 않는다. 시간 밖에도 내 기록은 읽을 수 있다", async () => {
    await (await ask(q())).text();
    await db.accessOverride.create({ data: { courseId: courseA, tab: "ai", onDate: toDateColumn(today(new Date())), mode: "closed" } });
    const res = await ask(q());
    expect(res.status).toBe(423);
    expect(await errorCode(res)).toBe("closed");
    expect(requests).toHaveLength(1);
    expect((await mine()).status).toBe(200);
  });

  it("수행평가가 진행 중이면 423 assessment_open이고 API를 부르지 않는다. 내 기록 읽기는 되고, 다른 강좌의 평가는 영향이 없다(이슈 193)", async () => {
    await (await ask(q())).text();
    const open = (courseId: string) => db.accessOverride.create({ data: { courseId, tab: "assessment", onDate: toDateColumn(today(new Date())), mode: "open" } });
    await open(world.courseB.id);
    expect(await finished(await ask(q()))).toBe(200);
    await open(courseA);
    const res = await ask(q());
    expect(res.status).toBe(423);
    expect((await res.json()).error).toEqual({ code: "assessment_open", message: "수행평가 시간에는 AI에게 질문할 수 없습니다." });
    expect(requests).toHaveLength(2);
    expect((await mine()).status).toBe(200);
  });

  it("답을 받는 중(기록 전)이어도 다음 질문은 한도에 세고, 끝나면 기록된다", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    seam.client = {
      async *stream() {
        await gate;
        yield* OK_SCRIPT.events;
      },
    } satisfies AiClient;
    try {
      const first = await ask(q());
      const second = await ask(q());
      expect(second.status).toBe(429);
      expect(await errorCode(second)).toBe("ai_student_limit");
      expect(await db.aiMessage.count()).toBe(0);
      release();
      expect(await finished(first)).toBe(200);
      expect(await db.aiMessage.count()).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("학생 일일 한도를 넘으면 429 ai_student_limit이고 API를 부르지 않는다(검사는 isOpen 뒤, 호출 앞)", async () => {
    vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "1");
    try {
      expect(await finished(await ask(q()))).toBe(200);
      const res = await ask(q());
      expect(res.status).toBe(429);
      expect(await errorCode(res)).toBe("ai_student_limit");
      expect(requests).toHaveLength(1);
      expect(await db.aiMessage.count()).toBe(2);
      // 닫힌 시간에는 한도 검사에 닿기 전에 423이다
      await db.accessOverride.create({ data: { courseId: courseA, tab: "ai", onDate: toDateColumn(today(new Date())), mode: "closed" } });
      expect((await ask(q())).status).toBe(423);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("스트림 중단", () => {
  it("답 도중 API 오류: 받은 만큼 기록하고 사용량은 출력 상한으로 청구해 더하며 error 이벤트를 보낸다", async () => {
    seam.client = fakeClient({ events: [{ type: "usage", usage: { ...USAGE, outputTokens: 1 } }, { type: "text", text: "맞는 부분은 양변에" }], failAfter: new Error("overloaded") });
    const res = await ask(q());
    expect(res.status).toBe(200);
    const seen = await events(res);
    expect(seen.map((e) => e.type)).toEqual(["text", "error"]);
    expect(seen[1].code).toBe("ai_failed");
    expect(seen[1].threadId).toBe((await db.aiThread.findFirstOrThrow()).id); // 기록된 스레드만 알린다
    const assistant = await db.aiMessage.findFirstOrThrow({ where: { role: "assistant" } });
    expect(assistant.content).toBe("맞는 부분은 양변에");
    expect(assistant.outputTokens).toBe(AI_MAX_OUTPUT_TOKENS); // 사용량을 끝까지 못 받으면 상한으로 청구
    const [daily] = await usageRows();
    expect(Number(daily.costUsd)).toBeCloseTo(Number(assistant.costUsd), 6);
    expect(Number(daily.costUsd)).toBeGreaterThan(0);
  });

  it("끝 신호 없이 스트림이 닫혀도 중단으로 보고 기록하고, 출력 토큰은 상한(AI_MAX_OUTPUT_TOKENS)으로 청구한다", async () => {
    seam.client = fakeClient({ events: [{ type: "usage", usage: { ...USAGE, outputTokens: 5 } }, { type: "text", text: "일부" }] });
    const seen = await events(await ask(q()));
    expect(seen[seen.length - 1].type).toBe("error");
    const assistant = await db.aiMessage.findFirstOrThrow({ where: { role: "assistant" } });
    expect(assistant.outputTokens).toBe(AI_MAX_OUTPUT_TOKENS);
    expect(Number(assistant.costUsd)).toBeCloseTo(costUsd({ ...USAGE, outputTokens: AI_MAX_OUTPUT_TOKENS }), 6);
  });

  it("글자 없이 실패한 첫 질문 뒤 같은 문항으로 다시 질문해도 403이 아니고 기록된다(DB에 없는 스레드 id를 알리지 않는다)", async () => {
    seam.client = fakeClient({ events: [], failAfter: new AiNotBilledError("connect") });
    const failed = await events(await ask(q()));
    expect(threadOf(failed)).toBeUndefined();
    seam.client = fakeClient(OK_SCRIPT);
    const retry = await ask(q());
    expect(retry.status).toBe(200);
    const seen = await events(retry);
    expect(seen[seen.length - 1].type).toBe("done");
    expect(await db.aiThread.count()).toBe(1);
  });

  it("기록 트랜잭션이 실패해도 일일 사용량은 따로 더해지고 record_failed에는 스레드 id가 없다", async () => {
    seam.client = fakeClient({ events: [{ type: "usage", usage: USAGE }, { type: "text", text: "가".repeat(20_001) }, { type: "end" }] }); // content 20000자 CHECK 위반
    const seen = await events(await ask(q()));
    expect(seen.map((e) => e.type)).toEqual(["text", "error"]);
    expect(seen[1].code).toBe("record_failed");
    expect(threadOf(seen)).toBeUndefined();
    expect(await db.aiMessage.count()).toBe(0);
    const [daily] = await usageRows();
    expect(Number(daily.costUsd)).toBeCloseTo(costUsd(USAGE), 6);
    expect(daily.requestCount).toBe(1);
  });

  it("글자 없이 실패해도 요청이 도착했으면 질문만 남겨 횟수에 넣고, 받은 입력 사용량과 출력 상한을 청구한다", async () => {
    seam.client = fakeClient({ events: [{ type: "usage", usage: { ...USAGE, outputTokens: 0 } }], failAfter: new Error("boom") });
    const seen = await events(await ask(q()));
    expect(seen.map((e) => e.type)).toEqual(["error"]);
    expect(threadOf(seen)).toBe((await db.aiThread.findFirstOrThrow()).id);
    expect(await db.aiMessage.findMany()).toMatchObject([{ role: "user", content: "어디서 시작해요?" }]);
    const [daily] = await usageRows();
    expect(Number(daily.costUsd)).toBeCloseTo(costUsd({ ...USAGE, outputTokens: AI_MAX_OUTPUT_TOKENS }), 6);
  });

  it("청구될 수 없게 실패하면(연결 실패·API 거절) 질문도 사용량도 남기지 않고 스레드 id를 알리지 않는다", async () => {
    seam.client = fakeClient({ events: [], failAfter: new AiNotBilledError("connect") });
    const seen = await events(await ask(q()));
    expect(threadOf(seen)).toBeUndefined();
    expect(await db.aiMessage.count()).toBe(0);
    expect(await usageRows()).toHaveLength(0);
  });

  it("클라이언트가 끊어도 서버는 끝까지 받아 기록하고 사용량을 더한다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    seam.client = {
      async *stream() {
        yield { type: "usage", usage: { ...USAGE, outputTokens: 1 } } as AiStreamEvent;
        yield { type: "text", text: "첫 조각" } as AiStreamEvent;
        await gate;
        yield { type: "text", text: " 둘째 조각" } as AiStreamEvent;
        yield { type: "usage", usage: USAGE } as AiStreamEvent;
        yield { type: "end" } as AiStreamEvent;
      },
    } satisfies AiClient;
    const res = await ask(q());
    const reader = res.body!.getReader();
    await reader.read(); // 첫 조각
    await reader.cancel(); // 학생이 화면을 닫았다
    release();
    await vi.waitFor(async () => expect(await db.aiMessage.count({ where: { role: "assistant" } })).toBe(1), { timeout: 5000 });
    const assistant = await db.aiMessage.findFirstOrThrow({ where: { role: "assistant" } });
    expect(assistant.content).toBe("첫 조각 둘째 조각");
    expect(assistant.outputTokens).toBe(USAGE.outputTokens);
    const [daily] = await usageRows();
    expect(Number(daily.costUsd)).toBeCloseTo(costUsd(USAGE), 6);
  });
});

describe("GET threads/mine", () => {
  it("내 스레드와 메시지만 돌려주고 비용·토큰은 싣지 않는다. 다른 학생의 것은 목록에 없다", async () => {
    const a1 = threadOf(await events(await ask(q({ message: "A1 질문" }))))!;
    const a2 = threadOf(await events(await ask(q({ message: "A2 질문" }), { as: tokenA2 })))!;
    const res = await mine();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { available: boolean; threads: { id: string; problemId: string; messages: Record<string, unknown>[] }[] };
    expect(body.available).toBe(true);
    expect(body.threads.map((t) => t.id)).toEqual([a1]);
    expect(body.threads[0].problemId).toBe(problem);
    expect(body.threads[0].messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(Object.keys(body.threads[0].messages[0]).sort()).toEqual(["content", "createdAt", "id", "role"]);
    expect(JSON.stringify(body)).not.toContain(a2);
    expect(JSON.stringify(body)).not.toContain("A2 질문");
    const other = (await (await mine({ as: tokenA2 })).json()) as { threads: { id: string }[] };
    expect(other.threads.map((t) => t.id)).toEqual([a2]);
  });

  it("?problemId로 한 문항의 것만 받고, 형식이 틀리면 400이다", async () => {
    await (await ask(q())).text();
    const other = await db.problem.create({ data: { unitId: (await db.unit.findFirstOrThrow({ where: { courseId: courseA } })).id, difficulty: "mid", bodyMd: "다른 문항", published: true } });
    await (await ask(q({ problemId: other.id }))).text();
    const filtered = (await (await mine({ query: `?problemId=${problem}` })).json()) as { threads: { problemId: string }[] };
    expect(filtered.threads.map((t) => t.problemId)).toEqual([problem]);
    expect((await mine({ query: "?problemId=abc" })).status).toBe(400);
  });

  it("무세션 401, 교사 403, 다른 강좌 학생 403. AI가 꺼져 있으면 available은 false이고 기록은 읽힌다", async () => {
    expect((await mine({ as: undefined })).status).toBe(401);
    expect((await mine({ as: tokenTeacherA })).status).toBe(403);
    expect((await mine({ as: tokenB1 })).status).toBe(403);
    await (await ask(q())).text();
    await db.aiSettings.update({ where: { courseId: courseA }, data: { enabled: false } });
    const body = (await (await mine()).json()) as { available: boolean; threads: unknown[] };
    expect(body.available).toBe(false);
    expect(body.threads).toHaveLength(1);
  });
});

describe("남은 횟수(이슈 270)", () => {
  type Quota = { remaining: number; blocked: string | null; resetInMs: number } | null;
  const quotaOf = async (as = tokenA1) => ((await (await mine({ as })).json()) as { available: boolean; quota: Quota });
  const asked = (studentId: string, at: Date) =>
    db.aiThread.create({ data: { courseId: courseA, studentId } }).then((t) => db.aiMessage.create({ data: { threadId: t.id, courseId: courseA, studentId, role: "user", content: "q", createdAt: at } }));

  it("서버가 센 값이다: 내 오늘(서울) 질문만 빼고, 자정까지 남은 시간을 준다. 금액은 싣지 않는다", async () => {
    await asked(world.studentA1.id, NOW);
    await asked(world.studentA1.id, new Date("2094-12-01T14:59:59Z")); // 서울 12-01 23:59:59
    await asked(world.studentA2.id, NOW);
    const body = await quotaOf();
    expect(body.quota).toEqual({ remaining: 29, blocked: null, resetInMs: 12 * 3600_000 });
    vi.setSystemTime(new Date("2094-12-02T15:00:00Z")); // 서울 다음 날 0시
    cookie.token = undefined;
    expect((await quotaOf((await createSession({ studentId: world.studentA1.id })).token)).quota?.remaining).toBe(30);
  });

  it("진행 중인 질문도 세고, 답 못 받은 질문은 세며, 0으로 세는 실패는 세지 않는다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    seam.client = {
      async *stream() {
        await gate;
        throw new Error("끊김");
      },
    } satisfies AiClient;
    const first = await ask(q());
    expect((await quotaOf()).quota?.remaining).toBe(29);
    release();
    await finished(first);
    expect((await quotaOf()).quota?.remaining).toBe(29);
    seam.client = fakeClient({ events: [], failAfter: new AiNotBilledError("거절") });
    await finished(await ask(q()));
    expect((await quotaOf()).quota?.remaining).toBe(29);
  });

  it.each(["done", "error"] as const)("%s를 알리기 전에 예약을 푼다(알림을 받고 바로 조회해도 두 번 세지 않는다)", async (type) => {
    const order: string[] = [];
    const prepared = await prepareAsk({ studentId: world.studentA1.id, courseId: courseA }, parseAskInput(q()), {
      getClient: () => fakeClient(type === "done" ? OK_SCRIPT : { events: [], failAfter: new Error("끊김") }),
      reserve: async () => ({ release: () => void order.push("release") }),
      now: () => new Date(),
    });
    await prepared.run((event) => order.push(event.type));
    expect(order.indexOf("release")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("release")).toBeLessThan(order.indexOf(type));
  });

  it("월 예산 소진은 창을 보인 채 monthly_budget, owner 스위치·강좌 끔은 창이 없고 quota가 null이다", async () => {
    await db.aiGlobal.create({ data: { id: 1, budgetStoppedMonth: toDateColumn("2094-12-01") } });
    expect(await quotaOf()).toMatchObject({ available: true, quota: { blocked: "monthly_budget" } });
    await db.aiGlobal.update({ where: { id: 1 }, data: { enabled: false } });
    expect(await quotaOf()).toMatchObject({ available: false, quota: null });
  });

  it("거절 문구도 창의 까닭과 같다. 코드와 상태 번호는 그대로다", async () => {
    const denied = async () => {
      const res = await ask(q());
      const { error } = (await res.json()) as { error: { code: string; message: string } };
      return [res.status, error.code, error.message];
    };
    await db.schoolClosure.create({ data: { schoolYearId: world.year.id, startsOn: toDateColumn("2094-12-01"), endsOn: toDateColumn("2094-12-31"), title: "방학" } });
    expect(await denied()).toEqual([429, "ai_daily_cap", expect.stringContaining("남은 수업일")]);
    await db.aiGlobal.create({ data: { id: 1, budgetStoppedMonth: toDateColumn("2094-12-01") } });
    expect(await denied()).toEqual([403, "ai_disabled", expect.stringContaining("다음 달")]);
    await db.aiGlobal.update({ where: { id: 1 }, data: { enabled: false } });
    expect(await denied()).toEqual([403, "ai_disabled", "AI 질문을 쓸 수 없습니다."]);
  });

  it("하루 전체 상한이 찼으면 daily_cap, 이번 달 수업일이 없으면 no_school_days다", async () => {
    await db.aiUsageDaily.create({ data: { onDate: toDateColumn("2094-12-02"), costUsd: "50", requestCount: 1 } });
    const body = await quotaOf();
    expect(body.quota).toMatchObject({ remaining: 30, blocked: "daily_cap" });
    expect(JSON.stringify(body.quota)).not.toMatch(/usd|cost|budgetUsd/i);
    await db.schoolClosure.create({ data: { schoolYearId: world.year.id, startsOn: toDateColumn("2094-12-01"), endsOn: toDateColumn("2094-12-31"), title: "방학" } });
    expect((await quotaOf()).quota?.blocked).toBe("no_school_days");
  });
});

describe("모델 고정", () => {
  it("AI_MODEL이 다른 값이면 운영 클라이언트가 503으로 거부하고, 키가 없어도 503이다", async () => {
    const { getAiClient } = await vi.importActual<typeof import("@/modules/ai/client")>("@/modules/ai/client");
    const unavailable = expect.objectContaining({ status: 503, code: "ai_unavailable" });
    try {
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      expect(() => getAiClient()).toThrowError(unavailable);
      vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
      vi.stubEnv("AI_MODEL", "claude-opus-5-5");
      expect(() => getAiClient()).toThrowError(unavailable);
      vi.stubEnv("AI_MODEL", AI_MODEL);
      expect(() => getAiClient()).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// 이슈 253: 가짜 HTTP 서버와 실제 SDK로, 어떤 실패가 30회·예산에 들어가는지 확인한다.
describe("첫 사용량을 받기 전의 실패", () => {
  let server: Server | undefined;
  const bodies: { system: unknown; messages: unknown }[] = [];
  type Mode = "no-headers" | "reset" | "cut-after-200" | "refused" | 429 | 529 | 500;

  async function fakeApi(mode: Mode) {
    bodies.length = 0;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (mode === "reset") req.socket.destroy();
        else if (mode === "cut-after-200") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.flushHeaders();
          setTimeout(() => res.destroy(), 20);
        } else if (typeof mode === "number") {
          res.writeHead(mode, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "거절" } }));
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    if (mode === "refused") await new Promise((resolve) => server!.close(resolve));
    seam.client = createAnthropicClient(new Anthropic({ apiKey: "test-key", baseURL: `http://127.0.0.1:${port}`, maxRetries: 0, timeout: 500, fetch: connectGuardedFetch() }), 1500, 0);
  }

  beforeEach(() => vi.stubEnv("AI_DAILY_LIMIT_PER_STUDENT", "1"));
  afterEach(() => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    server?.close();
  });

  it.each(["no-headers", "reset", "cut-after-200"] as const)("요청이 도착했을 수 있으면(%s) 예약 추정값을 비용에, 질문을 횟수에 넣는다", async (mode) => {
    await fakeApi(mode);
    const seen = await events(await ask(q()));
    expect(seen.map((e) => e.type)).toEqual(["error"]);
    expect(seen[0].message).toContain("횟수에 들어갑니다");
    expect(threadOf(seen)).toBe((await db.aiThread.findFirstOrThrow()).id);
    expect(await db.aiMessage.findMany()).toMatchObject([{ role: "user" }]);
    expect(bodies).toHaveLength(1);
    const [daily] = await usageRows();
    expect(Number(daily.costUsd)).toBeCloseTo(estimateMaxCostUsd(JSON.stringify(bodies[0].system).length + JSON.stringify(bodies[0].messages).length), 6);
    expect(daily.requestCount).toBe(1);
    expect(await errorCode(await ask(q()))).toBe("ai_student_limit");
  });

  it.each(["refused", 429, 529, 500] as const)("연결 실패·API 거절(%s)은 횟수도 비용도 남기지 않는다", async (mode) => {
    await fakeApi(mode);
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await ask(q());
      expect(res.status).toBe(200); // 한도 1회인데도 다시 물을 수 있다
      const seen = await events(res);
      expect(seen.map((e) => e.type)).toEqual(["error"]);
      expect(seen[0].message).toContain("잠시 뒤 다시 질문해 주세요");
      expect(threadOf(seen)).toBeUndefined();
    }
    // 429·529는 질문마다 한 번 더 보낸다(이슈 264)
    expect(bodies).toHaveLength(mode === "refused" ? 0 : mode === 500 ? 2 : 4);
    expect(await db.aiMessage.count()).toBe(0);
    expect(await usageRows()).toHaveLength(0);
  });

  it("429 뒤 다시 보낸 시도가 답하면 질문 하나·사용량 한 건만 남는다(이슈 264)", async () => {
    let received = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (++received === 1) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "거절" } }));
          return;
        }
        const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { "content-type": "text/event-stream" });
        event("message_start", { message: { usage: { input_tokens: 800, output_tokens: 1 } } });
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "답" } });
        event("message_delta", { delta: {}, usage: { output_tokens: 10 } });
        event("message_stop", {});
        res.end();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    seam.client = createAnthropicClient(new Anthropic({ apiKey: "test-key", baseURL, maxRetries: 0, fetch: connectGuardedFetch() }), 5000, 0);
    expect((await events(await ask(q()))).map((e) => e.type)).toEqual(["text", "done"]);
    expect(received).toBe(2);
    expect(await db.aiMessage.count()).toBe(2);
    const [daily] = await usageRows();
    expect(daily.requestCount).toBe(1);
    expect(Number(daily.costUsd)).toBeCloseTo(costUsd({ inputTokens: 800, outputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 0 }), 6);
  });
});
