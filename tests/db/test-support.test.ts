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

// pgboss 스키마는 실제 pg-boss가 만든 것일 수 있으므로, 이 시험이 만든 표만 지우고 스키마는 시험 전에 없었을 때만 지운다.
let pgbossExisted = true;
beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  pgbossExisted = (await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss'`).length > 0;
});
afterAll(async () => {
  await db.$executeRawUnsafe("DROP TABLE IF EXISTS pgboss.reset_probe");
  if (!pgbossExisted) await db.$executeRawUnsafe("DROP SCHEMA IF EXISTS pgboss CASCADE");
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
    await db.$executeRawUnsafe("CREATE TABLE IF NOT EXISTS pgboss.reset_probe (id int PRIMARY KEY)");
    await db.$executeRawUnsafe("INSERT INTO pgboss.reset_probe (id) VALUES (1) ON CONFLICT DO NOTHING");
    const migrations = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM _prisma_migrations`;
    await resetRows();
    await makeWorld();
    expect(await appRowCount()).toBeGreaterThan(0);

    await resetDb();

    expect(await appRowCount()).toBe(0);
    expect(await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM _prisma_migrations`).toEqual(migrations);
    expect(Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pgboss.reset_probe`)[0].n)).toBe(1);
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
    const sessionFor = async (teacher: { id: string }) => (await createSession({ teacherId: teacher.id })).token;
    return { rows, owner, other, course, sessionFor, ownerSession: await sessionFor(owner), otherSession: await sessionFor(other) };
  }

  it("다른 교사 세션이 모두 403이면 통과한다 (양성 대조 포함)", async () => {
    const { rows, other, otherSession, ownerSession } = await setup();
    await expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: other.id });
    await expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: other.id, ownerSession });
  });

  it("소유 교사 세션을 B로 넘기면 실패한다 (소유 강좌의 200을 격리 통과로 착각하지 않는다)", async () => {
    const { rows, owner, ownerSession } = await setup();
    await expect(expectOtherTeacherForbidden(rows, { call, session: ownerSession, teacherId: owner.id })).rejects.toThrow(/env.teacherId 소유/);
  });

  it("임시 비밀번호 교체 전 교사의 세션이면 실패한다 (그 세션은 소유권과 상관없이 403이다)", async () => {
    const { rows, other, otherSession } = await setup();
    await db.teacher.update({ where: { id: other.id }, data: { mustChangePassword: true } });
    await expect(expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: other.id })).rejects.toThrow(/교체 전/);
  });

  it("비활성 교사 세션이면 실패한다", async () => {
    const { rows, other, otherSession } = await setup();
    await db.teacher.update({ where: { id: other.id }, data: { disabledAt: new Date() } });
    await expect(expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: other.id })).rejects.toThrow(/비활성/);
  });

  it("학생 세션이면 실패한다", async () => {
    const { rows, other, course } = await setup();
    const student = await makeStudent({ course });
    const studentSession = (await createSession({ studentId: student.id })).token;
    await expect(expectOtherTeacherForbidden(rows, { call, session: studentSession, teacherId: other.id })).rejects.toThrow(/학생 세션/);
  });

  it("세션이 env.teacherId의 것이 아니거나 폐기·만료됐으면 실패한다", async () => {
    const { rows, owner, otherSession } = await setup();
    await expect(expectOtherTeacherForbidden(rows, { call, session: otherSession, teacherId: owner.id })).rejects.toThrow(/env.teacherId의 세션이 아니다/);
    await expect(expectOtherTeacherForbidden(rows, { call, session: "never-issued", teacherId: owner.id })).rejects.toThrow(/세션이 유효하지 않다/);
  });

  it("없는 강좌의 403은 소유권을 증명하지 않으므로 실패한다", async () => {
    const { rows, other, otherSession } = await setup();
    const ghost = crypto.randomUUID();
    const missing = { ...rows[0], path: `/api/admin/courses/${ghost}`, params: { courseId: ghost } };
    await expect(expectOtherTeacherForbidden([missing], { call, session: otherSession, teacherId: other.id })).rejects.toThrow(/강좌가 없다/);
  });

  it("양성 대조가 403이면 실패한다 (핸들러가 어긋나 소유 교사도 거부되는 줄)", async () => {
    const { rows, other, otherSession, ownerSession } = await setup();
    const alwaysForbidden: RouteHandler = async () => Response.json({ error: { code: "forbidden" } }, { status: 403 });
    await expect(
      expectOtherTeacherForbidden([{ ...rows[0], handler: alwaysForbidden }], { call, session: otherSession, teacherId: other.id, ownerSession }),
    ).rejects.toThrow(/양성 대조/);
  });

  it("200이 나오거나 403의 code가 다르면 실패한다", async () => {
    const { rows, other, otherSession } = await setup();
    const ok: RouteHandler = async () => Response.json({ ok: true });
    await expect(expectOtherTeacherForbidden([{ ...rows[0], handler: ok }], { call, session: otherSession, teacherId: other.id })).rejects.toThrow();
    const otherCode: RouteHandler = async () => Response.json({ error: { code: "csrf" } }, { status: 403 });
    await expect(expectOtherTeacherForbidden([{ ...rows[0], handler: otherCode }], { call, session: otherSession, teacherId: other.id })).rejects.toThrow();
  });

  it("403을 주더라도 요청이 DB를 바꿨다면 실패한다 (모든 표, 앞으로 생길 표 포함)", async () => {
    const { rows, other, otherSession } = await setup();
    const leaky: RouteHandler = async () => {
      await db.auditLog.create({ data: { actorType: "system", action: "leak" } });
      return Response.json({ error: { code: "forbidden" } }, { status: 403 });
    };
    await expect(expectOtherTeacherForbidden([{ ...rows[0], handler: leaky }], { call, session: otherSession, teacherId: other.id })).rejects.toThrow(/DB를 바꿨다/);
  });

  it("읽기만 해도 바뀌는 세션의 last_seen_at은 변경으로 세지 않는다", async () => {
    const { rows, other, otherSession } = await setup();
    const touching: RouteHandler = async () => {
      await db.session.updateMany({ data: { lastSeenAt: new Date(Date.now() + 60_000) } });
      return Response.json({ error: { code: "forbidden" } }, { status: 403 });
    };
    await expectOtherTeacherForbidden([{ ...rows[0], handler: touching }], { call, session: otherSession, teacherId: other.id });
  });

  it("빈 표는 실패한다", async () => {
    const { other, otherSession } = await setup();
    await expect(expectOtherTeacherForbidden([], { call, session: otherSession, teacherId: other.id })).rejects.toThrow();
  });
});
