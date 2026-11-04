import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as courseGet } from "@/app/api/admin/courses/[courseId]/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { routeCaller, type RouteHandler } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher, makeWorld } from "./support/builders";
import { expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRows, resetRuntime } from "./support/reset";

// tests/db/support의 도구 자체를 시험한다. 도구가 조용히 아무것도 안 하면(표를 못 비우거나, 403이 아닌데 통과시키거나) 다른 시험이 모두 헛돈다.

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

beforeAll(() => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$executeRawUnsafe("DROP SCHEMA IF EXISTS pgboss CASCADE");
  await db.$disconnect();
  vi.unstubAllEnvs();
});

const appRowCount = async () => {
  const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  let total = 0;
  for (const { tablename } of tables) total += Number((await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${tablename}"`))[0].n);
  return total;
};

describe("resetDb · resetRows · resetRuntime", () => {
  it("resetDb는 앱 표를 모두 비우되 마이그레이션 표와 pg-boss 스키마는 남긴다", async () => {
    await db.$executeRawUnsafe("CREATE SCHEMA IF NOT EXISTS pgboss");
    await db.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS pgboss.job (id int PRIMARY KEY)");
    await db.$executeRawUnsafe("INSERT INTO pgboss.job (id) VALUES (1) ON CONFLICT DO NOTHING");
    const migrations = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM _prisma_migrations`;
    await resetRows();
    await makeWorld();
    expect(await appRowCount()).toBeGreaterThan(0);

    await resetDb();

    expect(await appRowCount()).toBe(0);
    expect(await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM _prisma_migrations`).toEqual(migrations);
    expect(Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pgboss.job`)[0].n)).toBe(1);
  });

  it("resetRows는 외래 키(학생 → 강좌 RESTRICT 등)에 걸리지 않고 앱 표의 모든 행을 지운다", async () => {
    await resetRows();
    await makeWorld();
    await db.auditLog.create({ data: { actorType: "system", action: "reset.test" } });
    expect(await appRowCount()).toBeGreaterThan(0);

    await resetRows();

    expect(await appRowCount()).toBe(0);
  });

  it("resetRuntime은 세션·로그인 시도·감사만 비우고 교사·강좌·학생은 남긴다", async () => {
    await resetRows();
    const w = await makeWorld();
    await createSession({ studentId: w.studentA1.id });
    await db.loginAttempt.create({ data: { key: "reset-test", failCount: 1, windowStartedAt: new Date() } });
    await db.auditLog.create({ data: { actorType: "system", action: "reset.test" } });

    await resetRuntime();

    expect(await Promise.all([db.session.count(), db.loginAttempt.count(), db.auditLog.count()])).toEqual([0, 0, 0]);
    expect(await Promise.all([db.teacher.count(), db.course.count(), db.student.count()])).toEqual([2, 2, 4]);
  });
});

describe("makeTeacher · makeCourse · makeStudent", () => {
  it("지정하지 않은 값은 겹치지 않게 채운다 (같은 파일에서 여러 번 불러도 유일 제약에 걸리지 않는다)", async () => {
    await resetRows();
    const teacher = await makeTeacher();
    expect(teacher.role).toBe("teacher");
    const courses = [await makeCourse({ teacher }), await makeCourse({ teacher })];
    expect(new Set(courses.map((c) => c.classNo)).size).toBe(2);
    expect(courses[0].schoolYearId).toBe(courses[1].schoolYearId);
    const students = [await makeStudent({ course: courses[0] }), await makeStudent({ course: courses[0] })];
    expect(new Set(students.map((s) => s.codeHash)).size).toBe(2);
  });
});

describe("expectOtherTeacherForbidden", () => {
  async function setup() {
    await resetRows();
    const owner = await makeTeacher({ role: "owner" });
    const other = await makeTeacher({ role: "teacher" });
    const course = await makeCourse({ teacher: owner });
    const rows = [{ name: "강좌 조회", handler: courseGet as RouteHandler, method: "GET", path: `/api/admin/courses/${course.id}`, params: { courseId: course.id } }];
    const sessionFor = async (teacher: { id: string }) => (await createSession({ teacherId: teacher.id, mfaPending: false })).token;
    return { rows, owner, other, ownerSession: await sessionFor(owner), otherSession: await sessionFor(other) };
  }

  it("다른 교사 세션이 모두 403이면 통과한다", async () => {
    const { rows, other, otherSession } = await setup();
    await expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: other.id });
  });

  it("소유 교사 세션처럼 200이 나오면 실패한다 (표가 아무것도 못 잡는 상태를 막는다)", async () => {
    const { rows, owner, ownerSession } = await setup();
    await expect(expectOtherTeacherForbidden(rows, { call, session: ownerSession, teacherId: owner.id })).rejects.toThrow();
  });

  it("403을 주더라도 요청이 DB를 바꿨다면 실패한다", async () => {
    const { rows, other, otherSession } = await setup();
    const leaky: RouteHandler = async () => {
      await db.schoolYear.create({ data: { year: 2050, startsOn: new Date("2050-03-02"), endsOn: new Date("2051-02-28") } });
      return Response.json({ error: { code: "forbidden" } }, { status: 403 });
    };
    await expect(expectOtherTeacherForbidden([{ ...rows[0], handler: leaky }], { call, session: otherSession, teacherId: other.id })).rejects.toThrow(/DB를 바꿨다/);
  });

  it("빈 표는 실패한다", async () => {
    const { other, otherSession } = await setup();
    await expect(expectOtherTeacherForbidden([], { call, session: otherSession, teacherId: other.id })).rejects.toThrow();
  });
});
