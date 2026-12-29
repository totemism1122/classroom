import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { POST as changeRoute } from "@/app/api/admin/me/password/route";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { queryAuditLogs } from "@/modules/audit/read";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { DEVICE_MAX_FAILURES } from "@/modules/auth/rate-limit";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE, parseTeacherDevice, signTeacherDevice, generateTeacherDeviceId } from "@/modules/auth/teacher-device";
import { seoulEpochDay } from "@/lib/time";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, jsonRequest, sessionOf, setCookie, type RequestOptions } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher } from "./support/builders";
import { resetRows } from "./support/reset";

// 교사가 스스로 비밀번호 바꾸기 (이슈 225, ADR 0033).

vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return { ...actual, record: vi.fn(actual.record) };
});
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const PASSWORD = "Correct-Horse-Battery-9";
const NEW_PASSWORD = "A-brand-new-password-77";
const WRONG = "Wrong-Password-000000";
const EMAIL = "pc-me@example.test";
const OTHER = "pc-other@example.test";

let passwordHash: string;
let teacherId: string;
let otherId: string;

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  passwordHash = await hashPassword(PASSWORD);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetRows();
  cookie.token = undefined;
  vi.mocked(record).mockClear();
  teacherId = (await makeTeacher({ email: EMAIL, passwordHash, role: "teacher" })).id;
  otherId = (await makeTeacher({ email: OTHER, passwordHash, role: "owner" })).id;
});

const session = async (id = teacherId) => (await createSession({ teacherId: id })).token;
function change(token: string | undefined, body: unknown, opts: RequestOptions = {}) {
  cookie.token = token;
  return (changeRoute as (req: Request) => Promise<Response>)(jsonRequest("/api/admin/me/password", { body, session: token, ...opts }));
}
const good = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
const hashOf = async (id: string) => (await db.teacher.findUniqueOrThrow({ where: { id } })).passwordHash;
const alive = async (token: string) => (await findActiveSession(token)) !== null;
const login = (email: string, password: string) =>
  (loginRoute as (req: Request) => Promise<Response>)(jsonRequest("/api/auth/teacher", { body: { email, password } }));

describe("POST /api/admin/me/password", () => {
  it("바꾸면 다른 세션은 모두 끊기고, 지금 화면은 새 쿠키로 이어지며, 새 비밀번호로만 로그인한다", async () => {
    const [current, elsewhere] = [await session(), await session()];
    const othersSession = await session(otherId);
    const res = await change(current, good);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const next = sessionOf(res);
    expect(next).toBeTruthy();
    expect(next).not.toBe(current);
    expect(await alive(current)).toBe(false);
    expect(await alive(elsewhere)).toBe(false);
    expect(await alive(othersSession)).toBe(true);
    cookie.token = next;
    expect((await adminMe()).status).toBe(200);
    expect(await verifyPassword(await hashOf(teacherId), NEW_PASSWORD)).toBe(true);
    expect(await hashOf(otherId)).toBe(passwordHash);
    expect((await login(EMAIL, PASSWORD)).status).toBe(401);
    expect((await login(EMAIL, NEW_PASSWORD)).status).toBe(200);
  });

  it("신뢰 기기 표시는 모두 무효가 되고 이 브라우저의 쿠키는 지운다", async () => {
    const teacher = await db.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    const today = seoulEpochDay(new Date());
    const mark = signTeacherDevice(generateTeacherDeviceId(), teacherId, today, teacher.passwordChangedAt);
    const res = await change(await session(), good, { device: mark });
    expect(res.status).toBe(200);
    expect(setCookie(res, TEACHER_DEVICE_COOKIE)).toContain("Max-Age=0");
    const after = await db.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(parseTeacherDevice(mark, { teacherId, passwordChangedAt: after.passwordChangedAt }, today)).toBeUndefined();
  });

  it("작업 기록에 남기되 비밀번호·해시는 기록·응답·로그 어디에도 없다", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name));
    const bodies: string[] = [];
    bodies.push(await (await change(await session(), { currentPassword: WRONG, newPassword: NEW_PASSWORD })).text());
    bodies.push(await (await change(await session(), good)).text());
    const rows = await db.auditLog.findMany({ where: { action: "teacher.password_change" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "teacher", actorId: teacherId, courseId: null, target: null, meta: null });
    const everything = JSON.stringify([await db.auditLog.findMany(), bodies, ...spies.map((spy) => spy.mock.calls)]);
    for (const secret of [PASSWORD, NEW_PASSWORD, WRONG, passwordHash, await hashOf(teacherId)]) expect(everything).not.toContain(secret);
    spies.forEach((spy) => spy.mockRestore());
  });

  it("지금 비밀번호가 틀리면 400이고 아무것도 바꾸지 않는다", async () => {
    const [current, elsewhere] = [await session(), await session()];
    const res = await change(current, { currentPassword: WRONG, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("wrong_password");
    expect(await hashOf(teacherId)).toBe(passwordHash);
    expect([await alive(current), await alive(elsewhere)]).toEqual([true, true]);
  });

  it("정책 위반·지금과 같은 비밀번호·빠진 값은 400이다", async () => {
    const token = await session();
    for (const [body, code] of [
      [{ currentPassword: PASSWORD, newPassword: "short" }, "invalid_password"],
      [{ currentPassword: PASSWORD, newPassword: PASSWORD }, "invalid_password"],
      [{ currentPassword: PASSWORD }, "invalid_request"],
      [{ newPassword: NEW_PASSWORD }, "invalid_request"],
      [{ currentPassword: "", newPassword: NEW_PASSWORD }, "invalid_request"],
    ] as const) {
      const res = await change(token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res)).toBe(code);
    }
    expect(await hashOf(teacherId)).toBe(passwordHash);
  });

  it("같은 세션에서 5번 틀리면 잠기지만(429), 로그인과 다시 로그인한 세션의 변경은 막지 않는다", async () => {
    const stolen = await session();
    const wrong = { currentPassword: WRONG, newPassword: NEW_PASSWORD };
    for (let i = 0; i < DEVICE_MAX_FAILURES; i++) expect((await change(stolen, wrong)).status).toBe(400);
    const locked = await change(stolen, good); // 맞는 값이어도 잠긴 동안은 검증하지 않는다
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await hashOf(teacherId)).toBe(passwordHash);

    const relogin = await login(EMAIL, PASSWORD);
    expect(relogin.status).toBe(200);
    expect((await change(sessionOf(relogin), good)).status).toBe(200);
  });

  it("동시에 여러 번 보내도 검증은 5번까지다", async () => {
    const token = await session();
    // 연결 풀을 데워 두지 않으면 요청이 연결을 여는 순서대로 늘어서 동시에 겹치지 않는다.
    await Promise.all(Array.from({ length: 20 }, () => db.$executeRaw`SELECT pg_sleep(0.05)`));
    const results = await Promise.all(Array.from({ length: 40 }, () => change(token, { currentPassword: WRONG, newPassword: NEW_PASSWORD })));
    expect(results.filter((r) => r.status === 400)).toHaveLength(DEVICE_MAX_FAILURES);
    expect(results.filter((r) => r.status === 429)).toHaveLength(40 - DEVICE_MAX_FAILURES);
  });

  it("5번째로 틀려 잠기는 순간 작업 기록을 한 번 남긴다. 입력값은 없고 관리 교사의 학교 전체에만 보인다", async () => {
    const token = await session();
    const wrong = { currentPassword: WRONG, newPassword: NEW_PASSWORD };
    const locks = () => db.auditLog.findMany({ where: { action: "teacher.password_change.locked" } });
    for (let i = 0; i < DEVICE_MAX_FAILURES - 1; i++) await change(token, wrong);
    expect(await locks()).toHaveLength(0);
    for (let i = 0; i < 3; i++) await change(token, wrong);
    const rows = await locks();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "system", actorId: null, courseId: null, target: teacherId, meta: null });
    const seen = async (role: "owner" | "teacher", id: string, scope: string) =>
      (await queryAuditLogs({ teacherId: id, role }, new URLSearchParams({ scope }))).items.map((item) => item.action);
    expect(await seen("owner", otherId, "system")).toContain("teacher.password_change.locked");
    expect(await seen("teacher", teacherId, "account")).not.toContain("teacher.password_change.locked");
  });

  it("5번째가 맞는 값이면 잠금 기록을 남기지 않는다", async () => {
    const token = await session();
    for (let i = 0; i < DEVICE_MAX_FAILURES - 1; i++) await change(token, { currentPassword: WRONG, newPassword: NEW_PASSWORD });
    expect((await change(token, good)).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "teacher.password_change.locked" } })).toBe(0);
  });

  it("성공하면 그 시도 기록을 지운다", async () => {
    const token = await session();
    await change(token, { currentPassword: WRONG, newPassword: NEW_PASSWORD });
    expect((await change(token, good)).status).toBe(200);
    expect(await db.loginAttempt.count()).toBe(0);
  });

  it("무세션 401, 학생·임시 비밀번호 교사 403, 다른 사이트 403, JSON 아님 415", async () => {
    expect((await change(undefined, good)).status).toBe(401);
    const course = await makeCourse({ teacher: { id: teacherId } });
    const student = await makeStudent({ course });
    expect((await change((await createSession({ studentId: student.id })).token, good)).status).toBe(403);
    const invited = await makeTeacher({ email: "pc-temp@example.test", passwordHash, mustChangePassword: true });
    expect((await change(await session(invited.id), good)).status).toBe(403);
    const token = await session();
    expect((await change(token, good, { origin: "https://evil.example" })).status).toBe(403);
    expect((await change(token, good, { contentType: "text/plain" })).status).toBe(415);
    expect(await hashOf(teacherId)).toBe(passwordHash);
  });

  it("감사 기록은 같은 트랜잭션에 쓴다: 쓴 뒤에 실패해도 기록·비밀번호·세션이 모두 그대로다", async () => {
    const token = await session();
    const actual = await vi.importActual<typeof import("@/modules/audit")>("@/modules/audit");
    // 받은 client로 실제로 쓰고 실패한다. 트랜잭션 밖에 쓰면 이 행이 남는다.
    vi.mocked(record).mockImplementationOnce(async (...args) => {
      await actual.record(...args);
      throw new Error("audit down");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await change(token, good)).status).toBe(500);
    error.mockRestore();
    expect(await hashOf(teacherId)).toBe(passwordHash);
    expect(await alive(token)).toBe(true);
    expect(await db.auditLog.count()).toBe(0);
  });
});
