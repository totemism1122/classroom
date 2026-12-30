import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as askRoute from "@/app/api/courses/[courseId]/ai/ask/route";
import * as reissueRoute from "@/app/api/admin/courses/[courseId]/students/[id]/reissue/route";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { issueRemember, loginWithRemember } from "@/modules/auth/remember";
import { createSession } from "@/modules/auth/session";
import { loginStudent } from "@/modules/auth/student-login";
import { updateCourse } from "@/modules/courses/courses";
import { eraseByOperator } from "@/modules/courses/erasure";
import { linkStudents, unlinkStudents } from "@/modules/courses/links";
import { applyRoster } from "@/modules/courses/roster";
import { moveStudent, reissueCode, updateStudent } from "@/modules/courses/students";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

// 묶음 전체의 끊기(ADR 0038 4·5·7절, 이슈 298): 표의 각 줄에서 다른 과목의 세션·remember도 끊긴다. 묶이지 않은 학생은 그대로다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let world: World;
let math: { id: string };
let science: { id: string };
type Row = { id: string; courseId: string; number: number; code: string };
let a: Row; // 수학
let b: Row; // 과학(a와 묶음)
let lone: Row; // 수학, 묶이지 않음

beforeAll(async () => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});

const teacher = () => world.teacherA.id;
async function student(course: { id: string }, number: number, name = "한두리"): Promise<Row> {
  const code = generateCode();
  const row = await makeStudent({ course, number, name, codeHash: await hashCode(code) });
  return { id: row.id, courseId: course.id, number, code };
}
const pick = (...rows: Row[]) => rows.map((r) => ({ id: r.id, name: "한두리" }));

beforeEach(async () => {
  await resetDb();
  world = await makeWorld();
  math = world.courseA;
  science = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학" });
  await db.course.updateMany({ where: { id: { in: [math.id, science.id] } }, data: { rememberEnabled: true } });
  a = await student(math, 11);
  b = await student(science, 11);
  lone = await student(math, 12, "홀로");
});

const link = () => linkStudents(teacher(), [pick(a, b)]);
const remember = (s: Row) => db.$transaction((tx) => issueRemember(tx, { studentId: s.id, deviceLabel: "test", at: new Date() }));
/** 세션 하나와 remember 하나를 만든다. */
async function signIn(...rows: Row[]) {
  for (const s of rows) {
    await createSession({ studentId: s.id });
    expect(await remember(s)).not.toBeNull();
  }
}
const live = async (s: Row) => ({
  sessions: await db.session.count({ where: { studentId: s.id, revokedAt: null } }),
  remember: await db.rememberToken.count({ where: { studentId: s.id, revokedAt: null } }),
});
const NONE = { sessions: 0, remember: 0 };
const BOTH = { sessions: 1, remember: 1 };
const login = (code: string, extra: Partial<Parameters<typeof loginStudent>[0]> = {}) =>
  loginStudent({ code, did: undefined, trusted: false, ip: "10.1.1.1", deviceSummary: "t", remember: true, previousRememberCookie: undefined, previousSessionToken: undefined, at: new Date(), ...extra });
const redeem = (value: string) => loginWithRemember({ cookie: value, deviceSummary: "t", previousSessionToken: undefined, at: new Date() });

describe("표의 각 줄: 묶음 전체를 끊는다", () => {
  const severs: [string, () => Promise<unknown>][] = [
    ["재발급", () => reissueCode(teacher(), math.id, a.id, new Date())],
    ["비활성화", () => updateStudent(teacher(), math.id, a.id, { status: "inactive" }, new Date())],
    ["이름 바꿈", () => updateStudent(teacher(), math.id, a.id, { name: "다른이" }, new Date())],
    ["명단 다시 올리기로 이름 바꿈", () => applyRoster(teacher(), math.id, { rows: [{ number: 11, name: "다른이" }], issues: [] }, new Date())],
    [
      "강좌 이동",
      async () => moveStudent(teacher(), math.id, a.id, (await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" })).id, new Date()),
    ],
    ["묶기 풀기", async () => unlinkStudents(teacher(), (await db.studentLink.findFirstOrThrow()).id)],
    [
      "개인 삭제",
      async () => {
        await db.student.update({ where: { id: a.id }, data: { status: "inactive" } });
        await eraseByOperator(a.id, "11 한두리");
      },
    ],
  ];
  it.each(severs)("%s: 두 과목의 세션·remember가 모두 끊기고 묶이지 않은 학생은 남는다", async (_name, work) => {
    await link();
    await signIn(a, b, lone);
    await work();
    expect(await live(b)).toEqual(NONE);
    if (await db.student.findUnique({ where: { id: a.id } })) expect(await live(a)).toEqual(NONE);
    expect(await live(lone)).toEqual(BOTH);
  });

  it("묶이지 않은 학생의 이름을 바꾸면 지금처럼 로그인이 유지된다", async () => {
    await signIn(lone);
    await updateStudent(teacher(), math.id, lone.id, { name: "새이름" }, new Date());
    await applyRoster(teacher(), math.id, { rows: [{ number: 12, name: "또다른" }], issues: [] }, new Date());
    expect(await live(lone)).toEqual(BOTH);
  });

  it("재발급해도 다른 과목의 코드는 그대로다", async () => {
    await link();
    await reissueCode(teacher(), math.id, a.id, new Date());
    expect((await login(b.code)).kind).toBe("ok");
    expect((await login(a.code)).kind).toBe("invalid");
  });

  it("remember 도난 감지: 두 과목의 것을 모두 끊고 알림은 한 번", async () => {
    await link();
    const stolen = (await remember(a))!;
    const first = await redeem(stolen.value);
    expect(first.kind).toBe("ok");
    await db.rememberToken.updateMany({ data: { lastUsedAt: new Date(Date.now() - 3600_000) } });
    await signIn(b);
    expect((await redeem(stolen.value)).kind).toBe("rejected");
    expect(await live(a)).toEqual(NONE);
    expect(await live(b)).toEqual(NONE);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
  });
});

describe("자동 로그인 허용 (묶인 강좌가 모두 허용할 때만)", () => {
  it("강좌의 자동 로그인을 끄면 그 강좌와 묶인 행의 remember가 모두 폐기되고 세션은 남는다", async () => {
    await link();
    await signIn(a, b, lone);
    await updateCourse(teacher(), math.id, { rememberEnabled: false });
    expect(await live(a)).toEqual({ sessions: 1, remember: 0 });
    expect(await live(b)).toEqual({ sessions: 1, remember: 0 });
    expect(await live(lone)).toEqual({ sessions: 1, remember: 0 });
  });

  it("허용이 다른 과목끼리 묶으면 묶이는 행의 remember를 폐기하고, 발급·받기도 거부한다", async () => {
    const off = await remember(b);
    await db.course.update({ where: { id: science.id }, data: { rememberEnabled: false } });
    await db.rememberToken.updateMany({ data: { revokedAt: null } });
    await link();
    expect((await live(b)).remember).toBe(0);
    expect(await remember(a)).toBeNull();
    const result = await login(a.code);
    expect(result.kind === "ok" && result.remember).toBe(null);
    expect((await redeem(off!.value)).kind).toBe("rejected");
  });

  it("묶기 전에 받은 remember는 묶인 강좌가 허용하지 않으면 받지 않는다", async () => {
    const mine = (await remember(a))!;
    await link();
    await db.course.update({ where: { id: science.id }, data: { rememberEnabled: false } });
    expect(await redeem(mine.value)).toMatchObject({ kind: "rejected" });
  });
});

describe("중복 로그인 알림은 묶음 전체 기준", () => {
  it("서로 다른 과목에 기기 하나씩이면 알리고, 읽지 않은 알림이 있으면 더 만들지 않는다", async () => {
    await link();
    await login(a.code);
    expect(await db.notification.count()).toBe(0);
    await login(b.code);
    expect(await db.notification.count({ where: { kind: "duplicate_session" } })).toBe(1);
    await login(a.code);
    expect(await db.notification.count({ where: { kind: "duplicate_session" } })).toBe(1);
  });
});

describe("코드 재발급 화면: 묶인 과목", () => {
  const url = () => `/api/admin/courses/${math.id}/students/${a.id}/reissue`;
  const params = () => ({ courseId: math.id, id: a.id });
  const session = async (teacherId: string) => (await createSession({ teacherId })).token;

  it("GET은 묶인 과목을 보이고, 함께 재발급하면 두 코드가 응답에만 실리며 옛 코드는 쓸 수 없다", async () => {
    await link();
    const as = await session(teacher());
    const info = await json<{ linked: { number: number; name: string; courseLabel: string }[] }>(await call(reissueRoute.GET, "GET", url(), { as, params: params() }));
    expect(info.linked).toMatchObject([{ number: 11, name: "한두리", courseLabel: expect.stringContaining("과학 1학년") }]);
    const res = await call(reissueRoute.POST, "POST", url(), { as, params: params(), query: "?linked=1", empty: true });
    expect(res.status).toBe(200);
    const body = await json<{ code: string; linked: { number: number; code: string; courseLabel: string }[] }>(res);
    expect(body.linked).toHaveLength(1);
    expect((await login(a.code)).kind).toBe("invalid");
    expect((await login(b.code)).kind).toBe("invalid");
    expect((await login(body.code)).kind).toBe("ok");
    expect((await login(body.linked[0].code)).kind).toBe("ok");
    expect(await db.auditLog.count({ where: { action: "student.code_reissue" } })).toBe(2);
  });

  it("고르지 않으면 linked는 비고, 교사 B는 볼 수 없다", async () => {
    await link();
    const res = await call(reissueRoute.POST, "POST", url(), { as: await session(teacher()), params: params(), empty: true });
    expect((await json<{ linked: unknown[] }>(res)).linked).toEqual([]);
    expect((await call(reissueRoute.GET, "GET", url(), { as: await session(world.teacherB.id), params: params() })).status).toBe(403);
  });
});

describe("묶인 과목이 수행평가 중이면 AI는 423", () => {
  it("다른 과목의 평가 중에도 막히고, 묶이지 않았으면 그렇지 않다", async () => {
    await db.manualOpen.create({ data: { courseId: science.id, tab: "assessment", untilAt: new Date(Date.now() + 3600_000) } });
    const ask = async (s: Row) =>
      call(askRoute.POST, "POST", `/api/courses/${s.courseId}/ai/ask`, { as: (await createSession({ studentId: s.id })).token, params: { courseId: s.courseId }, body: {} });
    expect((await ask(a)).status).not.toBe(423);
    await link();
    const res = await ask(a);
    expect([res.status, await errorCode(res)]).toEqual([423, "assessment_open"]);
    expect((await ask(lone)).status).not.toBe(423);
  });
});
