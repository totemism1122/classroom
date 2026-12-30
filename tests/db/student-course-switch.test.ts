import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as accessRoute from "@/app/api/courses/[courseId]/access/route";
import * as switchRoute from "@/app/api/me/course/route";
import * as meRoute from "@/app/api/me/route";
import { db } from "@/lib/db";
import { toDateColumn, today } from "@/lib/time";
import { queryAuditLogs } from "@/modules/audit/read";
import { switchCourse } from "@/modules/auth/course-switch";
import { generateCode, hashCode } from "@/modules/auth/code";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { eraseByOperator } from "@/modules/courses/erasure";
import { linkStudents } from "@/modules/courses/links";
import { reissueCode } from "@/modules/courses/students";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, json, routeCaller, sessionOf, setCookie, type RouteCall } from "./support/auth-http";
import { makeCourse, makeStudent, makeWorld, type World } from "./support/builders";
import { expectWaiting, hold } from "./support/locks";
import { resetDb } from "./support/reset";

// 과목 바꾸기(ADR 0038 3·7절, 이슈 299): 묶인 과목으로만, 지금 세션 하나를 조건부로 폐기한 때만 새 세션, 만료 시각 이어받기.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let world: World;
let math: { id: string };
let science: { id: string };
let english: { id: string };
type Row = { id: string; courseId: string };
let a: Row; // 수학
let b: Row; // 과학(a와 묶음)
let other: Row; // 영어, 묶이지 않음

beforeAll(() => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});

async function student(course: { id: string }, number: number): Promise<Row> {
  const row = await makeStudent({ course, number, name: "한두리", codeHash: await hashCode(generateCode()) });
  return { id: row.id, courseId: course.id };
}

beforeEach(async () => {
  await resetDb();
  world = await makeWorld();
  math = world.courseA;
  science = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학" });
  english = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
  a = await student(math, 11);
  b = await student(science, 12);
  other = await student(english, 11);
  await linkStudents(world.teacherA.id, [[a, b].map((s) => ({ id: s.id, name: "한두리" }))]);
});

const tokenOf = async (s: Row) => (await createSession({ studentId: s.id })).token;
const post = (token: string, courseId: unknown, opts: RouteCall = {}) =>
  call(switchRoute.POST, "POST", "/api/me/course", { as: token, body: { courseId }, headers: { "x-student-id": a.id }, ...opts });
const liveSessions = (...rows: Row[]) => db.session.count({ where: { studentId: { in: rows.map((r) => r.id) }, revokedAt: null } });

describe("GET /api/me", () => {
  it("묶인 다른 과목의 강좌 id와 이름만 더 준다. 묶이지 않았으면 빈 목록이다", async () => {
    const mine = await json<{ linked: unknown[] }>(await call(meRoute.GET, "GET", "/api/me", { as: await tokenOf(a) }));
    expect(mine.linked).toEqual([{ courseId: science.id, label: expect.stringContaining("과학") }]);
    expect((await json<{ linked: unknown[] }>(await call(meRoute.GET, "GET", "/api/me", { as: await tokenOf(other) }))).linked).toEqual([]);
  });

  it("비활성인 다른 과목은 목록에 없다", async () => {
    await db.student.update({ where: { id: b.id }, data: { status: "inactive" } });
    expect((await json<{ linked: unknown[] }>(await call(meRoute.GET, "GET", "/api/me", { as: await tokenOf(a) }))).linked).toEqual([]);
  });
});

describe("POST /api/me/course", () => {
  it("지금 세션을 폐기하고 대상 학생의 새 세션을 주며, 만료 시각은 이어받는다. 감사에 남긴다", async () => {
    const token = await tokenOf(a);
    const expiresAt = new Date(Date.now() + 3600_000);
    await db.session.updateMany({ where: { studentId: a.id }, data: { expiresAt } });

    const res = await post(token, science.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: science.id });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const next = sessionOf(res)!;
    expect(Number(/Max-Age=(\d+)/.exec(setCookie(res, "__Host-classroom_session")!)![1])).toBeLessThanOrEqual(3600);
    expect(await findActiveSession(token)).toBeNull();
    expect((await findActiveSession(next))!).toMatchObject({ studentId: b.id, expiresAt });
    const [log] = await db.auditLog.findMany({ where: { action: "student.course_switch" } });
    expect(log).toMatchObject({ actorType: "student", actorId: a.id, courseId: math.id, target: b.id, meta: { courseId: science.id } });

    // 개인 삭제는 감사 기록의 대상 식별값도 지운다
    await db.student.update({ where: { id: b.id }, data: { status: "inactive" } });
    await eraseByOperator(b.id, "12 한두리");
    expect((await db.auditLog.findUniqueOrThrow({ where: { id: log.id } })).target).toBeNull();
  });

  it("묶이지 않은 강좌·지금 강좌·없는 강좌·비활성 대상은 403이고 지금 세션은 그대로다", async () => {
    const token = await tokenOf(a);
    for (const courseId of [english.id, math.id, "00000000-0000-4000-8000-000000000000", "abc", 3]) {
      expect((await post(token, courseId)).status, String(courseId)).toBe(403);
    }
    await db.student.update({ where: { id: b.id }, data: { status: "inactive" } });
    expect((await post(token, science.id)).status).toBe(403);
    expect(await findActiveSession(token)).not.toBeNull();
    expect(await liveSessions(b, other)).toBe(0);
  });

  it("X-Student-Id가 없으면 400, 다르면 409, 다른 사이트면 403, 무세션이면 401이다", async () => {
    const token = await tokenOf(a);
    expect(await errorCode(await post(token, science.id, { headers: {} }))).toBe("student_id_required");
    expect(await errorCode(await post(token, science.id, { headers: { "x-student-id": b.id } }))).toBe("session_changed");
    expect((await post(token, science.id, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("no-such-token", science.id)).status).toBe(401);
    expect(await liveSessions(b)).toBe(0);
  });

  it("같은 세션으로 동시에 두 번 바꿔도 새 세션은 하나다", async () => {
    const token = await tokenOf(a);
    const statuses = (await Promise.all([post(token, science.id), post(token, science.id)])).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 401]);
    expect(await liveSessions(a, b)).toBe(1);
  });

  it("가드를 지난 뒤 만료된 세션으로는 새 세션이 생기지 않는다", async () => {
    await tokenOf(a);
    const { id: sessionId } = await db.session.findFirstOrThrow({ where: { studentId: a.id } });
    await db.session.update({ where: { id: sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(switchCourse({ studentId: a.id, courseId: math.id, sessionId }, science.id, new Date())).rejects.toMatchObject({ status: 401 });
    expect(await liveSessions(b)).toBe(0);
  });

  it("감사 화면에는 어느 과목의 누구로 들어갔는지 이름으로 보인다. 내 강좌 밖의 id는 풀지 않고, 기록에는 id만 있다", async () => {
    await post(await tokenOf(a), science.id);
    const outsider = await makeStudent({ course: world.courseB, number: 7, name: "남의학생", codeHash: await hashCode(generateCode()) });
    await db.auditLog.create({ data: { actorType: "student", actorId: a.id, courseId: math.id, action: "student.course_switch", target: outsider.id, meta: { courseId: world.courseB.id } } });
    const { items } = await queryAuditLogs({ teacherId: world.teacherA.id, role: "teacher" }, new URLSearchParams({ action: "student.course_switch" }));
    expect(items.map((i) => [i.target, i.detail]).sort()).toEqual(
      [
        [b.id, expect.stringMatching(/^과학 1학년 .*반 12번 한두리$/)],
        [outsider.id, null],
      ].sort(),
    );
    expect(JSON.stringify(items.map((i) => i.meta))).not.toMatch(/한두리|과학/);
  });

  it("가드를 지난 뒤 재발급이 커밋되면 새 세션이 생기지 않는다(강좌 잠금을 기다린다)", async () => {
    const token = await tokenOf(a);
    const commit = await hold(async (tx) => {
      for (const id of [math.id, science.id].sort()) await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    });
    let reissue: Promise<unknown> | undefined;
    let switching: Promise<Response> | undefined;
    try {
      reissue = reissueCode(world.teacherA.id, math.id, a.id, new Date());
      await expectWaiting(reissue);
      switching = post(token, science.id); // 가드는 아직 살아 있는 세션을 본다
      await expectWaiting(switching, 2);
    } finally {
      await commit();
    }
    await reissue;
    expect((await switching!).status).toBe(401);
    expect(await liveSessions(a, b)).toBe(0);
  });
});

describe("다른 과목이 평가 중일 때의 AI 안내 (access의 aiBlock)", () => {
  const block = async (s: Row) =>
    (await json<{ aiBlock: { open: boolean; other: boolean; opensAt: string | null } }>(await call(accessRoute.GET, "GET", "/a", { as: await tokenOf(s), params: { courseId: s.courseId } }))).aiBlock;
  const openAssessment = (courseId: string) => db.manualOpen.create({ data: { courseId, tab: "assessment", untilAt: new Date(Date.now() + 3600_000) } });

  it("묶인 다른 과목이 평가 중이면 other로 열리고, 묶이지 않은 학생에게는 영향이 없다", async () => {
    expect(await block(a)).toMatchObject({ open: false, other: false });
    await openAssessment(science.id);
    expect(await block(a)).toMatchObject({ open: true, other: true });
    expect(await block(other)).toMatchObject({ open: false, other: false });
    await openAssessment(math.id); // 내 과목이 평가 중이면 내 안내가 먼저다
    expect(await block(a)).toMatchObject({ open: true, other: false });
  });

  it("진행 중이 아니면 다음 시작은 묶인 과목의 것도 본다", async () => {
    const tomorrow = toDateColumn(today(new Date(Date.now() + 86_400_000)));
    await db.accessOverride.create({ data: { courseId: science.id, tab: "assessment", onDate: tomorrow, mode: "open" } });
    expect(await block(a)).toMatchObject({ open: false, opensAt: expect.any(String) });
    expect(await block(other)).toMatchObject({ open: false, opensAt: null });
  });
});
