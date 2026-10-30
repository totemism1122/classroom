import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { issueRemember, loginWithRemember, revokeAllRememberForStudent } from "@/modules/auth/remember";
import { revokeAllForStudent } from "@/modules/auth/session";
import { loginStudent } from "@/modules/auth/student-login";
import { lockStudent } from "@/modules/courses/scope";
import { reissueCode, updateStudent } from "@/modules/courses/students";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";

// 로그인이 구 코드로 학생을 조회한 직후 재발급·비활성화가 커밋되면, 그 뒤에 세션과 remember가 새로 생기면 안 된다
// (ARCHITECTURE 7절 "재발급 후 구 코드 불가"). 로그인 트랜잭션의 첫 문장이 학생 행을 code_hash·status로 다시 확인하며 잠근다.

const EMAIL = "race-t@example.test";
const YEAR = 2076;

let teacherId: string;
let courseId: string;

beforeAll(() => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
async function clean() {
  const courses = await db.course.findMany({ where: { teacher: { email: EMAIL } }, select: { id: true } });
  const ids = courses.map((c) => c.id);
  await db.student.deleteMany({ where: { courseId: { in: ids } } });
  await db.course.deleteMany({ where: { id: { in: ids } } });
  await db.schoolYear.deleteMany({ where: { year: YEAR } });
  await db.teacher.deleteMany({ where: { email: EMAIL } });
  await db.auditLog.deleteMany({ where: { courseId: { in: ids } } });
  await db.loginAttempt.deleteMany({});
}
afterAll(async () => {
  await clean();
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await clean();
  const t = await db.teacher.create({ data: { email: EMAIL, passwordHash: "x", role: "teacher" } });
  const y = await db.schoolYear.create({ data: { year: YEAR, startsOn: new Date(`${YEAR}-03-02`), endsOn: new Date(`${YEAR + 1}-02-28`) } });
  const c = await db.course.create({ data: { schoolYearId: y.id, teacherId: t.id, subject: "수학", grade: 1, classNo: 1, rememberEnabled: true } });
  teacherId = t.id;
  courseId = c.id;
});

const loginInput = (code: string) => ({
  code,
  did: undefined,
  trusted: false,
  ip: "10.9.9.9",
  deviceSummary: "race",
  remember: true,
  previousRememberCookie: undefined,
  previousSessionToken: undefined,
  at: new Date(),
});
const live = async (studentId: string) => ({
  sessions: await db.session.count({ where: { studentId, revokedAt: null } }),
  remember: await db.rememberToken.count({ where: { studentId, revokedAt: null } }),
});

describe("로그인 대 재발급·비활성화 경합", () => {
  it("재발급이 코드를 바꾼 채 커밋 전이면, 구 코드 로그인은 기다렸다가 실패하고 세션·remember가 남지 않는다", async () => {
    const oldCode = generateCode();
    const s = await db.student.create({ data: { courseId, number: 1, codeHash: await hashCode(oldCode), codeIssuedAt: new Date() } });
    const newHash = await hashCode(generateCode());

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let updated!: () => void;
    const updatedP = new Promise<void>((r) => (updated = r));
    // 재발급 트랜잭션을 열어 두고 로그인이 학생 행 앞에서 기다리게 한다.
    const reissue = db.$transaction(
      async (tx) => {
        await tx.student.updateMany({ where: { id: s.id }, data: { codeHash: newHash } });
        updated();
        await gate;
        await revokeAllForStudent(s.id, new Date(), tx);
        await revokeAllRememberForStudent(s.id, new Date(), tx);
      },
      { timeout: 60_000 },
    );
    await updatedP;

    const login = loginStudent(loginInput(oldCode));
    // 로그인이 잠금 대기에 들어갈 때까지 본다(PostgreSQL의 대기 중 잠금).
    for (let i = 0; i < 400; i++) {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_locks WHERE NOT granted`;
      if (n > 0n) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await reissue;
    expect((await login).kind).toBe("invalid");
    expect(await live(s.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("비활성화 트랜잭션이 커밋 전이면, 로그인은 기다렸다가 실패한다", async () => {
    const code = generateCode();
    const s = await db.student.create({ data: { courseId, number: 1, codeHash: await hashCode(code), codeIssuedAt: new Date() } });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let updated!: () => void;
    const updatedP = new Promise<void>((r) => (updated = r));
    const deactivate = db.$transaction(
      async (tx) => {
        await tx.student.updateMany({ where: { id: s.id }, data: { status: "inactive" } });
        updated();
        await gate;
        await revokeAllForStudent(s.id, new Date(), tx);
        await revokeAllRememberForStudent(s.id, new Date(), tx);
      },
      { timeout: 60_000 },
    );
    await updatedP;
    const login = loginStudent(loginInput(code));
    for (let i = 0; i < 400; i++) {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_locks WHERE NOT granted`;
      if (n > 0n) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await deactivate;
    expect((await login).kind).toBe("invalid");
    expect(await live(s.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("remember 쿠키 사용이 재발급의 토큰 폐기(커밋 전)와 겹치면, 기다렸다가 거부되고 새 세션이 남지 않는다", async () => {
    const s = await db.student.create({ data: { courseId, number: 1, codeHash: await hashCode(generateCode()), codeIssuedAt: new Date() } });
    const cookie = await db.$transaction((tx) => issueRemember(tx, { studentId: s.id, deviceLabel: "race", at: new Date() }));
    expect(cookie).not.toBeNull();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let revoked!: () => void;
    const revokedP = new Promise<void>((r) => (revoked = r));
    // 재발급과 같은 순서: 학생 행 잠금 -> remember 폐기 -> 세션 폐기 -> (커밋 전에 대기)
    const reissue = db.$transaction(
      async (tx) => {
        await lockStudent(tx, courseId, s.id);
        await revokeAllRememberForStudent(s.id, new Date(), tx);
        revoked();
        await gate;
        await revokeAllForStudent(s.id, new Date(), tx);
      },
      { timeout: 60_000 },
    );
    await revokedP;
    const use = loginWithRemember({ cookie: cookie!.value, deviceSummary: "race", previousSessionToken: undefined, at: new Date() });
    for (let i = 0; i < 400; i++) {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_locks WHERE NOT granted`;
      if (n > 0n) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await reissue;
    expect((await use).kind).toBe("rejected");
    expect(await live(s.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("실제 서비스로 동시에 부르면(재발급·비활성화 각 6회) 어떤 순서로 끝나도 살아 있는 세션·remember가 남지 않는다", async () => {
    for (let i = 1; i <= 6; i++) {
      const code = generateCode();
      const s = await db.student.create({ data: { courseId, number: i, codeHash: await hashCode(code), codeIssuedAt: new Date() } });
      const action =
        i % 2 === 0
          ? reissueCode(teacherId, courseId, s.id, new Date())
          : updateStudent(teacherId, courseId, s.id, { status: "inactive" }, new Date());
      await Promise.all([loginStudent(loginInput(code)), action]);
      expect(await live(s.id), `학생 ${i}`).toEqual({ sessions: 0, remember: 0 });
    }
  });
});
