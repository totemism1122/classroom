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

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];
const backendPid = async (tx: Tx) => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;

/**
 * 백엔드 pid를 가진 트랜잭션에 막혀 있는 다른 백엔드가 n개 이상이 될 때까지 기다리고, 그 pid들을 돌려준다.
 * 전역 pg_locks를 보지 않으므로 다른 시험이 같이 돌아도 오판하지 않는다.
 * 같은 행 잠금을 기다리는 여럿 중 첫 대기자만 보유자에게 막히고, 나머지는 앞선 대기자에게 막힌다(PostgreSQL의 튜플 잠금 대기열).
 */
async function waitForBlockedBy(pid: number, n: number): Promise<number[]> {
  for (let i = 0; i < 400; i++) {
    const rows = await db.$queryRaw<{ pid: number }[]>`SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (rows.length >= n) return rows.map((r) => r.pid);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("잠금 대기가 생기지 않았습니다.");
}
const activeTokens = () => db.rememberToken.count({ where: { studentId, revokedAt: null } });
const lockStudentRow = (tx: Tx) =>
  tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId}::uuid FOR NO KEY UPDATE`;

describe("자동 로그인 끄기 대 코드 로그인(이 기기 기억) 경합", () => {
  it("로그인이 토큰을 발급한 채 커밋 전이면, 끄기는 기다렸다가 그 토큰도 폐기한다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let issued!: () => void;
    const issuedP = new Promise<void>((r) => (issued = r));
    let loginPid = 0;
    // 로그인 트랜잭션: 학생 행 잠금 -> rememberEnabled=true 읽음 -> 토큰 INSERT -> (커밋 전에 대기)
    const login = db.$transaction(
      async (tx) => {
        loginPid = await backendPid(tx);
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
    await waitForBlockedBy(loginPid, 1); // 끄기가 로그인이 잡은 학생 행 앞에서 기다린다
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
    let blockerPid = 0;
    // 학생 행을 잡고 있는 트랜잭션: 끄기가 이 행 앞에서 멈춘다.
    const blocker = db.$transaction(
      async (tx) => {
        blockerPid = await backendPid(tx);
        await lockStudentRow(tx);
        held();
        await gate;
      },
      { timeout: 60_000 },
    );
    await heldP;

    const turnOff = updateCourse(teacherId, courseId, { rememberEnabled: false });
    const [turnOffPid] = await waitForBlockedBy(blockerPid, 1);
    // 끄기가 학생 행 대기열에서 로그인보다 앞서도록 로그인은 그 뒤에 시작한다(로그인은 앞선 대기자인 끄기에 막힌다)
    const login = db.$transaction((tx) => issueRemember(tx, { studentId, deviceLabel: "race", at: new Date() }), { timeout: 60_000 });
    await waitForBlockedBy(turnOffPid, 1);

    release();
    await blocker;
    await turnOff;
    expect(await login).toBeNull();
    expect(await activeTokens()).toBe(0);
  });

  // subject·grade·classNo를 바꾸는 강좌 UPDATE는 유니크 인덱스 열을 건드려 행 잠금이 FOR UPDATE로 올라가고, 이 잠금은 FK 검사의 KEY SHARE와 충돌한다.
  // 끄기가 그 UPDATE를 한 뒤에 학생 행을 기다리면, 학생 행을 쥔 채 강좌 행에 KEY SHARE를 요청하는 트랜잭션(알림 INSERT·remember 회전의 FK 검사)과 순환한다.
  // 그래서 학생 행 잠금과 폐기는 강좌 UPDATE보다 먼저 한다.
  it("이름 변경과 끄기가 섞인 요청은, 학생 행을 쥔 채 강좌 행 KEY SHARE를 요청하는 트랜잭션과 교착하지 않는다", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let holderPid = 0;
    // 학생 행을 잡은 로그인 트랜잭션. 알림 INSERT의 FK 검사처럼 강좌 행에 KEY SHARE를 건다.
    const holder = db.$transaction(
      async (tx) => {
        holderPid = await backendPid(tx);
        await lockStudentRow(tx);
        held();
        await gate;
        await tx.$queryRaw`SELECT id FROM courses WHERE id = ${courseId}::uuid FOR KEY SHARE`;
      },
      { timeout: 60_000 },
    );
    await heldP;

    const patch = updateCourse(teacherId, courseId, { subject: "과학", rememberEnabled: false });
    await waitForBlockedBy(holderPid, 1); // 끄기가 학생 행 앞에서 기다린다
    go();

    const results = await Promise.allSettled([holder, patch]);
    expect(results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))).toEqual(["ok", "ok"]);
    expect(await db.course.findUniqueOrThrow({ where: { id: courseId } })).toMatchObject({ subject: "과학", rememberEnabled: false });
  });
});
