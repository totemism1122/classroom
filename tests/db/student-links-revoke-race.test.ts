import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { issueRemember, loginWithRemember } from "@/modules/auth/remember";
import { createSession } from "@/modules/auth/session";
import { loginStudent } from "@/modules/auth/student-login";
import { linkStudents } from "@/modules/courses/links";
import { reissueCode } from "@/modules/courses/students";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { makeCourse, makeStudent, makeWorld, type World } from "./support/builders";
import { expectWaiting, hold } from "./support/locks";
import { resetDb } from "./support/reset";

// 묶음 전체의 끊기(ADR 0038 4절)와 로그인·자동 로그인의 겹침.

// 켜면 부를 때마다 번갈아 빈 묶음을 돌려준다: 잠그는 사이 묶음이 계속 바뀌는 상황
const churn = vi.hoisted(() => ({ on: false, calls: 0 }));
vi.mock("@/modules/auth/linked", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/modules/auth/linked")>();
  const linkedMembers: typeof real.linkedMembers = async (studentId, client) => {
    const rows = await real.linkedMembers(studentId, client);
    return churn.on && churn.calls++ % 2 === 0 ? [] : rows;
  };
  return { linkedMembers };
});

let world: World;
let math: { id: string };
let science: { id: string };
type Row = { id: string; code: string };
let a: Row;
let b: Row;

beforeAll(() => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});

async function student(course: { id: string }): Promise<Row> {
  const code = generateCode();
  const row = await makeStudent({ course, number: 11, name: "한두리", codeHash: await hashCode(code) });
  return { id: row.id, code };
}

beforeEach(async () => {
  churn.on = false;
  await resetDb();
  world = await makeWorld();
  math = world.courseA;
  science = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학" });
  await db.course.updateMany({ where: { id: { in: [math.id, science.id] } }, data: { rememberEnabled: true } });
  a = await student(math);
  b = await student(science);
  await linkStudents(world.teacherA.id, [[a, b].map((s) => ({ id: s.id, name: "한두리" }))]);
});

const reissue = (withLinked = false) => reissueCode(world.teacherA.id, math.id, a.id, new Date(), withLinked);
const login = (code: string) =>
  loginStudent({ code, did: undefined, trusted: false, ip: "10.2.2.2", deviceSummary: "race", remember: true, previousRememberCookie: undefined, previousSessionToken: undefined, at: new Date() });
const remember = (s: Row) => db.$transaction((tx) => issueRemember(tx, { studentId: s.id, deviceLabel: "race", at: new Date() }));
const redeem = (value: string) => loginWithRemember({ cookie: value, deviceSummary: "race", previousSessionToken: undefined, at: new Date() });
/** 한 번 쓴 뒤 유예가 지난 쿠키: 다시 쓰면 도난 처리 */
async function stolenCookie(s: Row): Promise<string> {
  const { value } = (await remember(s))!;
  await redeem(value);
  await db.rememberToken.updateMany({ data: { lastUsedAt: new Date(Date.now() - 3600_000) } });
  return value;
}
const liveOf = async (...ids: string[]) => ({
  sessions: await db.session.count({ where: { studentId: { in: ids }, revokedAt: null } }),
  remember: await db.rememberToken.count({ where: { studentId: { in: ids }, revokedAt: null } }),
});

describe("끊기와 로그인의 겹침", () => {
  it("다른 과목의 로그인이 커밋 전이면 재발급은 그 학생 행을 기다려, 막 만든 세션까지 끊는다(학생 행 잠금)", async () => {
    // 코드 로그인과 같은 순서: 내 학생 행 잠금 → 세션. 강좌는 잠그지 않는다.
    const commit = await hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM students WHERE id = ${b.id}::uuid FOR NO KEY UPDATE`;
      await createSession({ studentId: b.id }, new Date(), tx);
    });
    const work = reissue();
    try {
      await expectWaiting(work);
    } finally {
      await commit();
    }
    await work;
    expect(await liveOf(a.id, b.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("함께 재발급하는 중에 다른 과목의 옛 코드로 로그인하면, 기다렸다가 실패한다", async () => {
    // 마지막 걸음(감사 기록) 앞에서 재발급을 멈춰 둘 수 있게 a의 세션 행을 붙잡는다.
    await createSession({ studentId: a.id });
    const commit = await hold((tx) => tx.$queryRaw`SELECT id FROM sessions WHERE student_id = ${a.id}::uuid FOR UPDATE`);
    const work = reissue(true);
    let loggingIn: ReturnType<typeof login> | undefined;
    try {
      await expectWaiting(work);
      loggingIn = login(b.code);
      await expectWaiting(loggingIn, 2);
    } finally {
      await commit();
    }
    await work;
    expect((await loggingIn!).kind).toBe("invalid");
    expect(await liveOf(a.id, b.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("다른 과목의 자동 로그인이 커밋 전에 도난이 감지되면, 기다렸다가 그 세션까지 끊는다", async () => {
    const stolen = await stolenCookie(a);
    await remember(b);
    // 회전과 같은 순서: 토큰 행 갱신 → 세션 INSERT.
    const commit = await hold(async (tx) => {
      await tx.rememberToken.updateMany({ where: { studentId: b.id }, data: { lastUsedAt: new Date() } });
      await createSession({ studentId: b.id }, new Date(), tx);
    });
    const theft = redeem(stolen);
    try {
      await expectWaiting(theft);
    } finally {
      await commit();
    }
    expect((await theft).kind).toBe("rejected");
    expect(await liveOf(a.id, b.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("다른 과목의 코드 로그인이 커밋 전에 도난이 감지되면, 학생 행을 기다려 그 세션까지 끊는다", async () => {
    const stolen = await stolenCookie(a);
    const commit = await hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM students WHERE id = ${b.id}::uuid FOR NO KEY UPDATE`;
      await createSession({ studentId: b.id }, new Date(), tx);
    });
    const theft = redeem(stolen);
    try {
      await expectWaiting(theft);
    } finally {
      await commit();
    }
    expect((await theft).kind).toBe("rejected");
    expect(await liveOf(a.id, b.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("도난 처리가 잠금을 기다리는 사이 묶음에 과목이 늘면, 다시 읽어 그 학생까지 끊는다", async () => {
    const stolen = await stolenCookie(a);
    const english = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
    const c = await student(english);
    await createSession({ studentId: c.id });
    const { linkId } = await db.studentLinkMember.findUniqueOrThrow({ where: { studentId: a.id } });
    const commit = await hold(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${math.id}::uuid FOR NO KEY UPDATE`;
      await tx.studentLinkMember.create({ data: { linkId, studentId: c.id, courseId: english.id, teacherId: world.teacherA.id, schoolYearId: world.year.id } });
    });
    const theft = redeem(stolen);
    try {
      await expectWaiting(theft);
    } finally {
      await commit();
    }
    expect((await theft).kind).toBe("rejected");
    expect(await liveOf(a.id, b.id, c.id)).toEqual({ sessions: 0, remember: 0 });
  });

  it("잠그는 사이 묶음이 세 번 내리 바뀌면 409지만, 내 토큰·세션은 끊고 알림을 남긴다", async () => {
    const stolen = await stolenCookie(a);
    churn.on = true;
    await expect(redeem(stolen)).rejects.toMatchObject({ status: 409 });
    expect(await liveOf(a.id)).toEqual({ sessions: 0, remember: 0 });
    const notice = await db.notification.findFirstOrThrow({ where: { kind: "remember_reuse" } });
    expect(notice.body).toContain("묶인 다른 과목은 해제하지 못했습니다");
  });

  it("두 과목에서 동시에 도난이 감지돼도 교착 없이 모두 끊기고 알림은 한 번이다", async () => {
    const cookies = [(await remember(a))!, (await remember(b))!];
    for (const cookie of cookies) await redeem(cookie.value);
    await db.rememberToken.updateMany({ data: { lastUsedAt: new Date(Date.now() - 3600_000) } });
    const release = await hold(async (tx) => {
      for (const id of [math.id, science.id].sort()) await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    });
    const both = Promise.all(cookies.map((cookie) => redeem(cookie.value)));
    try {
      await expectWaiting(both, 2);
    } finally {
      await release();
    }
    expect((await both).map((r) => r.kind)).toEqual(["rejected", "rejected"]);
    expect(await liveOf(a.id, b.id)).toEqual({ sessions: 0, remember: 0 });
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
  });

  it("묶인 학생 여럿이 한꺼번에 두 과목으로 로그인해도 모두 성공한다(로그인 경로에 새 교착 없음)", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => login(i % 2 === 0 ? a.code : b.code)));
    expect(results.map((r) => r.kind)).toEqual(Array(8).fill("ok"));
  });
});
