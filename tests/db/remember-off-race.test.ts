import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { issueRemember } from "@/modules/auth/remember";
import { updateCourse } from "@/modules/courses/courses";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";

// 강좌의 자동 로그인 끄기와 동시에 일어나는 코드 로그인("이 기기 기억")의 경합.
// 로그인 트랜잭션은 학생 행을 잠근 뒤 course.rememberEnabled를 읽고 토큰을 INSERT한다. 끄기가 학생 행을 잠그지 않고 폐기하면
// 아직 커밋되지 않은 그 토큰을 보지 못해 살아남고, 다시 켰을 때 되살아난다. 끄기는 폐기 전에 강좌 학생 행을 잠가 로그인이 끝나길 기다린다.
// 잠금 순서는 ADR 0013: 강좌 → 학생 행 → 토큰 → 세션.

const EMAIL = "remoff-race-t@example.test";
const YEAR = 2074;

let teacherId: string;
let courseId: string;
let studentId: string;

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
  const s = await db.student.create({ data: { courseId: c.id, number: 1, codeHash: await hashCode(generateCode()), codeIssuedAt: new Date() } });
  teacherId = t.id;
  courseId = c.id;
  studentId = s.id;
});

/** 대기 중인 잠금 요청이 n개 이상이 될 때까지 기다린다. */
async function waitForWaiters(n: number) {
  for (let i = 0; i < 400; i++) {
    const [{ count }] = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*)::bigint AS count FROM pg_locks WHERE NOT granted`;
    if (count >= BigInt(n)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("잠금 대기가 생기지 않았습니다.");
}
const activeTokens = () => db.rememberToken.count({ where: { studentId, revokedAt: null } });
const lockStudentRow = (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) =>
  tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId}::uuid FOR NO KEY UPDATE`;

describe("자동 로그인 끄기 대 코드 로그인(이 기기 기억) 경합", () => {
  it("로그인이 토큰을 발급한 채 커밋 전이면, 끄기는 기다렸다가 그 토큰도 폐기한다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let issued!: () => void;
    const issuedP = new Promise<void>((r) => (issued = r));
    // 로그인 트랜잭션: 학생 행 잠금 -> rememberEnabled=true 읽음 -> 토큰 INSERT -> (커밋 전에 대기)
    const login = db.$transaction(
      async (tx) => {
        await lockStudentRow(tx);
        const cookie = await issueRemember(tx, { studentId, deviceLabel: "race", at: new Date() });
        expect(cookie).not.toBeNull();
        issued();
        await gate;
      },
      { timeout: 60_000 },
    );
    await issuedP;

    let finished = false;
    const turnOff = updateCourse(teacherId, courseId, { rememberEnabled: false }).then(() => (finished = true));
    await waitForWaiters(1); // 끄기가 학생 행 앞에서 기다린다
    expect(finished).toBe(false);

    release();
    await login;
    await turnOff;
    expect(await activeTokens()).toBe(0);
    // 다시 켜도 그 토큰은 되살아나지 않는다
    await updateCourse(teacherId, courseId, { rememberEnabled: true });
    expect(await activeTokens()).toBe(0);
  });

  it("끄기가 먼저 학생 행을 잡았으면, 로그인은 기다렸다가 꺼진 강좌를 보고 토큰을 발급하지 않는다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    // 학생 행을 잡고 있는 트랜잭션: 끄기가 이 행 앞에서 멈춘다(강좌 UPDATE는 이미 끝낸 상태).
    const blocker = db.$transaction(
      async (tx) => {
        await lockStudentRow(tx);
        held();
        await gate;
      },
      { timeout: 60_000 },
    );
    await heldP;

    const turnOff = updateCourse(teacherId, courseId, { rememberEnabled: false });
    await waitForWaiters(1);
    // 끄기가 학생 행 대기열에서 로그인보다 앞서도록 로그인은 그 뒤에 시작한다
    const login = db.$transaction((tx) => issueRemember(tx, { studentId, deviceLabel: "race", at: new Date() }), { timeout: 60_000 });
    await waitForWaiters(2);

    release();
    await blocker;
    await turnOff;
    expect(await login).toBeNull();
    expect(await activeTokens()).toBe(0);
  });
});
