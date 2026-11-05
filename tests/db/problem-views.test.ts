import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as viewRoute from "@/app/api/courses/[courseId]/problems/[problemId]/view/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { DWELL_MAX_MS, MERGE_WINDOW_MS, VIEWS_PER_MINUTE, recordProblemView } from "@/modules/problems/views";
import { errorCode, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

// 학생 열람 기록 쓰기(ADR 0018 2절·이력 #54): POST …/problems/:problemId/view. 라우트 핸들러를 실제 DB로 부른다.
// 합산·상한·분당 한도의 시각은 서비스의 `at` 인자로 고정한다(벽시계에 기대지 않는다).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));

let world: World;
let courseA: string;
let courseB: string;
let stA1: string; // 학생 A1 세션
let stA2: string;
let stB1: string;
let teacherA: string;
let problem: string; // courseA의 공개 문항
let hidden: string; // courseA의 미공개 문항
let foreign: string; // courseB의 공개 문항

const T0 = new Date("2030-03-04T01:00:00.000Z");
const plus = (ms: number) => new Date(T0.getTime() + ms);

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET); // 분당 한도의 키(HMAC)
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
  courseB = world.courseB.id;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  teacherA = (await createSession({ teacherId: world.teacherA.id, mfaPending: false })).token;
  stA1 = (await createSession({ studentId: world.studentA1.id })).token;
  stA2 = (await createSession({ studentId: world.studentA2.id })).token;
  stB1 = (await createSession({ studentId: world.studentB1.id })).token;
  // 소단원·문항은 월드 표가 아니라서 resetRuntime이 지운다: 시험마다 만든다.
  const unitA = await db.unit.create({ data: { courseId: courseA, chapter: "1", section: "1-1", title: "단원 A", sort: 1 } });
  const unitB = await db.unit.create({ data: { courseId: courseB, chapter: "1", section: "1-1", title: "단원 B", sort: 1 } });
  problem = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "공개", published: true } })).id;
  hidden = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "비공개", published: false } })).id;
  foreign = (await db.problem.create({ data: { unitId: unitB.id, difficulty: "low", bodyMd: "남의 강좌", published: true } })).id;
});

type Opts = { as?: string; body?: unknown; type?: string | null; origin?: string };
const view = (courseId: string, problemId: string, opts: Opts = {}) =>
  call(viewRoute.POST, "POST", `/api/courses/${courseId}/problems/${problemId}/view`, { as: stA1, body: { dwellMs: 1000 }, params: { courseId, problemId }, ...opts });
const rows = (studentId = world.studentA1.id, problemId = problem) => db.problemView.findMany({ where: { studentId, problemId }, orderBy: { openedAt: "asc" } });

describe("권한과 입력 검증", () => {
  it("학생이 자기 강좌의 공개 문항에 보내면 200 { ok: true }이고 본인 행이 한 개 생긴다", async () => {
    const res = await view(courseA, problem, { body: { dwellMs: 4200 } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ studentId: world.studentA1.id, problemId: problem, dwellMs: 4200 });
  });

  it("무세션 401, 교사 세션 403, 다른 강좌 학생 403, 비활성 학생 403: 행은 생기지 않는다", async () => {
    const inactive = (await createSession({ studentId: world.inactiveA.id })).token;
    expect((await view(courseA, problem, { as: undefined })).status).toBe(401);
    expect((await view(courseA, problem, { as: teacherA })).status).toBe(403);
    expect((await view(courseA, problem, { as: stB1 })).status).toBe(403);
    expect((await view(courseA, problem, { as: inactive })).status).toBe(403);
    expect(await db.problemView.count()).toBe(0);
  });

  it("다른 강좌의 문항 id는 403(존재 여부를 알리지 않는다): 내 강좌 경로든 그 문항의 강좌 경로든 행이 없다", async () => {
    const res = await view(courseA, foreign);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("forbidden");
    expect((await view(courseB, foreign)).status).toBe(403); // 학생 A1은 courseB 경로 자체가 403이다
    expect(await db.problemView.count()).toBe(0);
  });

  it("없는 문항 id와 형식이 틀린 id도 403이다", async () => {
    expect((await view(courseA, "00000000-0000-4000-8000-000000000000")).status).toBe(403);
    expect((await view(courseA, "not-a-uuid")).status).toBe(403);
    expect(await db.problemView.count()).toBe(0);
  });

  it("이 강좌의 미공개 문항도 같은 403이고(존재 여부를 알리지 않는다) 행이 생기지 않는다", async () => {
    const res = await view(courseA, hidden);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("forbidden");
    expect(await db.problemView.count()).toBe(0);
  });

  it("다른 출처 요청은 403, JSON이 아니면 415: 행이 생기지 않는다", async () => {
    expect((await view(courseA, problem, { origin: "https://evil.test" })).status).toBe(403);
    expect((await view(courseA, problem, { type: "text/plain" })).status).toBe(415);
    expect((await view(courseA, problem, { type: null })).status).toBe(415);
    expect(await db.problemView.count()).toBe(0);
  });

  it("본문은 { dwellMs }만 받는다: 모르는 키(studentId 등)·없는 값·숫자가 아닌 값은 400", async () => {
    for (const body of [{ dwellMs: 1, studentId: world.studentA2.id }, {}, { dwellMs: "5" }, { dwellMs: null }, { dwellMs: [1] }, [1], "5"]) {
      expect((await view(courseA, problem, { body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(await db.problemView.count()).toBe(0);
  });

  it("dwellMs는 0~30분으로 자르고 반올림한다(음수 0, 소수 반올림, 아주 큰 값 상한)", async () => {
    expect((await view(courseA, problem, { body: { dwellMs: -50 } })).status).toBe(200);
    expect((await rows())[0].dwellMs).toBe(0);
    await db.problemView.deleteMany();
    expect((await view(courseA, problem, { body: { dwellMs: 1234.6 } })).status).toBe(200);
    expect((await rows())[0].dwellMs).toBe(1235);
    await db.problemView.deleteMany();
    expect((await view(courseA, problem, { body: { dwellMs: 1e308 } })).status).toBe(200);
    expect((await rows())[0].dwellMs).toBe(DWELL_MAX_MS);
  });

  it("본문의 학생 id는 쓸 수 없고, 기록은 항상 세션의 학생 것이다(다른 학생 행은 그대로)", async () => {
    await view(courseA, problem, { as: stA2, body: { dwellMs: 7 } });
    expect((await rows(world.studentA1.id)).length).toBe(0);
    expect((await rows(world.studentA2.id)).map((r) => r.dwellMs)).toEqual([7]);
  });
});

describe("합산·상한 (서비스, 시각 고정)", () => {
  const record = (dwellMs: number, at: Date, studentId = world.studentA1.id, problemId = problem) => recordProblemView(studentId, courseA, problemId, dwellMs, at);

  it("opened_at은 수신 시각 − dwellMs이다(클라이언트 시계를 믿지 않는다)", async () => {
    await record(10_000, T0);
    const [saved] = await rows();
    expect(saved.openedAt.getTime()).toBe(T0.getTime() - 10_000);
    expect(saved.dwellMs).toBe(10_000);
  });

  it("직전 기록이 끝난 시각에서 60초 안에 시작한 열람은 새 행 없이 dwell_ms에 더한다", async () => {
    await record(10_000, T0); // [T0-10s, T0]
    await record(5_000, plus(MERGE_WINDOW_MS + 5_000)); // 시작 T0+60s: 끝에서 정확히 60초 → 합산
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0].dwellMs).toBe(15_000);
    expect(saved[0].openedAt.getTime()).toBe(T0.getTime() - 10_000); // 처음 연 시각은 그대로
  });

  it("60초를 넘겨 시작하면 새 행이다(합산 뒤 끝 시각 = opened_at + dwell_ms 기준)", async () => {
    await record(10_000, T0);
    await record(5_000, plus(MERGE_WINDOW_MS + 5_000)); // 합산: [T0-10s, T0+5s]
    await record(1_000, plus(5_000 + MERGE_WINDOW_MS + 1_000 + 1)); // 시작 = 끝 + 60s + 1ms
    const saved = await rows();
    expect(saved).toHaveLength(2);
    expect(saved.map((r) => r.dwellMs)).toEqual([15_000, 1_000]);
  });

  it("끝보다 일찍 시작한 겹치는 열람(늦게 도착한 조각)도 합산한다", async () => {
    await record(30_000, T0);
    await record(10_000, plus(-5_000)); // 시작 T0-15s < 앞 기록의 끝
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0].dwellMs).toBe(40_000);
  });

  it("합계도 30분 상한이고, 한 번에 보낸 값도 30분으로 잘린다", async () => {
    await record(99_999_999, T0);
    expect((await rows())[0].dwellMs).toBe(DWELL_MAX_MS);
    await record(60_000, plus(1_000));
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0].dwellMs).toBe(DWELL_MAX_MS);
  });

  it("학생·문항이 다르면 합치지 않는다", async () => {
    const other = await db.problem.create({ data: { unitId: (await db.problem.findUniqueOrThrow({ where: { id: problem } })).unitId, difficulty: "mid", bodyMd: "다른 문항", published: true } });
    await record(1_000, T0);
    await record(1_000, T0, world.studentA2.id);
    await record(1_000, T0, world.studentA1.id, other.id);
    expect(await db.problemView.count()).toBe(3);
  });

  it("같은 학생·문항의 동시 요청도 행을 하나로 합친다", async () => {
    await Promise.all([1, 2, 3, 4, 5].map((n) => record(n * 1_000, T0)));
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0].dwellMs).toBe(15_000);
  });
});

describe("학생당 분당 30건", () => {
  const record = (studentId: string, at: Date) => recordProblemView(studentId, courseA, problem, 0, at);

  it("31번째부터 429(Retry-After), 다른 학생은 영향이 없고, 창이 지나면 다시 받는다", async () => {
    expect(VIEWS_PER_MINUTE).toBe(30);
    for (let i = 0; i < VIEWS_PER_MINUTE; i++) await record(world.studentA1.id, T0);
    const over = await record(world.studentA1.id, T0).then(() => null, (e: unknown) => e);
    expect(over).toMatchObject({ status: 429, code: "too_many_views" });
    expect((over as { headers?: Record<string, string> }).headers?.["Retry-After"]).toMatch(/^\d+$/);

    await expect(record(world.studentA2.id, T0)).resolves.toBeUndefined();
    await expect(record(world.studentA1.id, plus(2 * 60_000))).resolves.toBeUndefined();
  });

  it("한도는 라우트에서도 같다: 31번째 요청이 429이고 응답에 Retry-After가 있다", async () => {
    for (let i = 0; i < VIEWS_PER_MINUTE; i++) expect((await view(courseA, problem, { body: { dwellMs: 0 } })).status).toBe(200);
    const res = await view(courseA, problem, { body: { dwellMs: 0 } });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await view(courseA, problem, { as: stA2, body: { dwellMs: 0 } })).status).toBe(200);
  });
});

describe("남의 열람 기록을 읽는 경로는 없다", () => {
  it("view 라우트는 POST만 내보낸다(GET·PUT·PATCH·DELETE 없음)", () => {
    expect(Object.keys(viewRoute)).toEqual(["POST"]);
  });
});
