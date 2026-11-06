import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as passwordRoute } from "@/app/api/auth/teacher/password/route";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { limitKey } from "@/modules/auth/rate-limit";
import { findActiveSession } from "@/modules/auth/session";
import { changeTemporaryPassword } from "@/modules/auth/teacher-password";
import { resetTeacher } from "@/modules/auth/teacher-accounts";
import { EMAIL_RULE } from "@/modules/auth/teacher-login";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, jsonRequest, sessionOf, type RequestOptions } from "./support/auth-http";
import { makeTeacher } from "./support/builders";
import { resetRows } from "./support/reset";

// 리뷰 반려 항목(동시 요청 우회, 세션 발급 재확인, 비밀번호 교체 경합, 임시 비밀번호 만료 재확인)의 재현 테스트(ADR 0021).
// 끼어들기가 필요한 곳은 실제 함수를 감싼 spy에서 일을 하나 더 시켜서 만든다.

vi.mock("@/modules/auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/password")>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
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
const TEMP = "Tmp-Pass-Abcdefgh2";
const NEW_PASSWORD = "A-brand-new-password-77";
const IP = "203.0.113.31";
const EMAILS = { ready: "th-ready@example.test", fresh: "th-fresh@example.test", admin: "th-admin@example.test" };
const DAY = 24 * 3600_000;
const MAX = EMAIL_RULE.max;

let passwordHash: string;
let tempHash: string;
let readyId: string;
let freshId: string;
let adminId: string;

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  passwordHash = await hashPassword(PASSWORD);
  tempHash = await hashPassword(TEMP);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetRows();
  cookie.token = undefined;
  readyId = (await makeTeacher({ email: EMAILS.ready, passwordHash, role: "teacher" })).id;
  freshId = (
    await makeTeacher({ email: EMAILS.fresh, passwordHash: tempHash, role: "teacher", mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 7 * DAY) })
  ).id;
  adminId = (await makeTeacher({ email: EMAILS.admin, passwordHash, role: "owner" })).id;
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(record).mockReset(); // 쓰이지 않은 mockImplementationOnce도 지우고 원래 구현으로 되돌린다
  vi.mocked(verifyPassword).mockReset();
});

type Handler = (req: Request) => Promise<Response>;
async function call(handler: Handler, path: string, opts: RequestOptions = {}) {
  cookie.token = opts.session;
  return handler(jsonRequest(path, { ip: IP, ...opts }));
}
const login = (email: string, password: string) => call(loginRoute, "/api/auth/teacher", { body: { email, password } });
const change = (session: string, newPassword: string) => call(passwordRoute, "/api/auth/teacher/password", { body: { newPassword }, session });
const emailRow = (email: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:email", email) } });
async function verifyPasswordReal(hash: string, password: string) {
  const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
  return actual.verifyPassword(hash, password);
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tally = (statuses: number[]) => statuses.reduce<Record<number, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});

describe("비밀번호 단계는 검증 전에 이메일 키를 먼저 올린다 (선차감)", () => {
  it("같은 이메일로 틀린 비밀번호 40개를 동시에 보내면 검증은 5번뿐이고 나머지는 해시 없이 429다", async () => {
    vi.mocked(verifyPassword).mockClear();
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => login(EMAILS.ready, "wrong-password-here")))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: MAX, 429: 40 - MAX });
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(MAX);
    // 잠긴 뒤에는 맞는 비밀번호도 해시 없이 거부된다
    vi.mocked(verifyPassword).mockClear();
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(429);
    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled();
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
  });

  it("없는 이메일도 같다: 동시 40개 → 401은 5개", async () => {
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => login("th-nobody@example.test", "wrong-password-here")))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: MAX, 429: 40 - MAX });
  });

  it("한도 안의 마지막(5번째) 시도가 맞으면 로그인되고 기록이 지워진다 (비밀번호가 유일한 추측 단계이므로 성공하면 지운다)", async () => {
    for (let i = 0; i < MAX - 1; i++) expect((await login(EMAILS.ready, "wrong-password-here")).status).toBe(401);
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(200);
    expect(sessionOf(res)).toBeDefined();
    expect(await emailRow(EMAILS.ready)).toBeNull();
    // 잠금 audit은 실패로 한도에 닿았을 때만 남긴다 (성공한 5번째 시도는 남기지 않는다)
    expect(await db.auditLog.count({ where: { action: "teacher.login.locked" } })).toBe(0);
  });

  it("5번째 시도가 틀리면 그 순간 잠기고 audit은 한 번만 남는다", async () => {
    for (let i = 0; i < MAX; i++) expect((await login(EMAILS.ready, "wrong-password-here")).status).toBe(401);
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("too_many_attempts");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(sessionOf(res)).toBeUndefined();
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "teacher.login.locked" } })).toBe(1);
  });

  it("정상 로그인은 곧바로 정식 세션이고, 성공 뒤 카운트는 0이다", async () => {
    await login(EMAILS.ready, "wrong-password-here");
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1);
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(200);
    expect(await findActiveSession(sessionOf(res)!)).toMatchObject({ teacherId: readyId });
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("정상 로그인 여러 명이 동시에 들어와도 한 사람의 흐름은 깨지지 않는다", async () => {
    const [a, b] = await Promise.all([login(EMAILS.ready, PASSWORD), login(EMAILS.admin, PASSWORD)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("형식 오류(400)는 세지 않는다", async () => {
    for (const raw of ["not json", "{}", JSON.stringify({ email: EMAILS.ready }), JSON.stringify({ email: EMAILS.ready, password: "" }), JSON.stringify({ email: EMAILS.ready, password: PASSWORD, trustDevice: "yes" })]) {
      expect((await call(loginRoute, "/api/auth/teacher", { raw })).status, raw).toBe(400);
    }
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("IP 키는 실패했을 때만 센다 (성공한 로그인은 IP 행을 만들지 않는다)", async () => {
    await login(EMAILS.ready, PASSWORD);
    expect(await db.loginAttempt.count()).toBe(0); // 성공하면 이메일 행도 지운다
    await login(EMAILS.ready, "wrong-password-here");
    expect(await db.loginAttempt.count()).toBe(2); // 이메일 행 + IP 행
  });
});

describe("세션 발급 트랜잭션은 교사 행을 잠그고 다시 확인한다", () => {
  /**
   * 세션 발급 트랜잭션 안에서 새 세션을 만든 직후(audit 기록 시점, 아직 커밋 전)에 reset을 동시에 시작시킨다.
   * 교사 행 잠금이 없으면 reset이 먼저 커밋되고, 아직 커밋되지 않은 새 세션을 보지 못해 폐기에서 빠진다.
   */
  function resetDuring(teacherId: string) {
    let resetting: Promise<unknown> | undefined;
    const actualRecord = vi.mocked(record).getMockImplementation()!;
    vi.mocked(record).mockImplementationOnce(async (...args) => {
      resetting = resetTeacher(adminId, teacherId, new Date());
      await delay(400);
      return actualRecord(...args);
    });
    return () => resetting;
  }

  it("로그인과 reset이 겹쳐도 새 세션이 살아남지 않는다", async () => {
    const getReset = resetDuring(readyId);
    const res = await login(EMAILS.ready, PASSWORD);
    await getReset();
    // 로그인이 먼저 커밋됐더라도(200) reset이 그 뒤에 세션을 모두 폐기해야 한다
    const session = sessionOf(res);
    if (session) expect(await findActiveSession(session)).toBeNull();
    expect(await db.session.count({ where: { teacherId: readyId, revokedAt: null } })).toBe(0);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: readyId } })).mustChangePassword).toBe(true);
  });

  it("검증한 뒤 비밀번호가 바뀌었으면(reset이 커밋됐다면) 세션을 만들지 않고 일반 실패와 같은 401이다", async () => {
    const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
    vi.mocked(verifyPassword).mockImplementation(actual.verifyPassword);
    vi.mocked(verifyPassword).mockImplementationOnce(async (...args) => {
      const ok = await actual.verifyPassword(...args); // 옛 비밀번호로 검증이 끝난 직후에 reset이 커밋된다
      await db.teacher.update({ where: { id: readyId }, data: { passwordHash: tempHash, mustChangePassword: true } });
      return ok;
    });
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_credentials");
    expect(sessionOf(res)).toBeUndefined();
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1); // 실패로 센다
  });

  it("검증한 뒤 교사가 비활성화되었으면 세션을 만들지 않는다", async () => {
    const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
    vi.mocked(verifyPassword).mockImplementation(actual.verifyPassword);
    vi.mocked(verifyPassword).mockImplementationOnce(async (...args) => {
      const ok = await actual.verifyPassword(...args);
      await db.teacher.update({ where: { id: readyId }, data: { disabledAt: new Date() } });
      return ok;
    });
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(401);
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
  });
});

describe("비밀번호 교체는 검증한 상태가 그대로일 때만 확정한다", () => {
  async function pendingSession() {
    const res = await login(EMAILS.fresh, TEMP);
    expect(await res.json()).toEqual({ next: "password" });
    return sessionOf(res)!;
  }

  it("교체와 reset이 겹쳐도 새 정식 세션이 살아남지 않는다", async () => {
    const pending = await pendingSession();
    let resetting: Promise<unknown> | undefined;
    const actualRecord = vi.mocked(record).getMockImplementation()!;
    vi.mocked(record).mockImplementationOnce(async (...args) => {
      resetting = resetTeacher(adminId, freshId, new Date());
      await delay(400);
      return actualRecord(...args);
    });
    const res = await change(pending, NEW_PASSWORD);
    await resetting;
    const full = sessionOf(res);
    if (full) expect(await findActiveSession(full)).toBeNull();
    expect(await db.session.count({ where: { teacherId: freshId, revokedAt: null } })).toBe(0);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).mustChangePassword).toBe(true);
  });

  it("검증한 뒤 reset이 새 임시 비밀번호를 정했다면 409 account_changed이고 아무것도 확정되지 않는다", async () => {
    const pending = await pendingSession();
    const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
    vi.mocked(verifyPassword).mockImplementation(actual.verifyPassword);
    const otherHash = await hashPassword("Another-Temp-Password-5");
    vi.mocked(verifyPassword).mockImplementationOnce(async (...args) => {
      const same = await actual.verifyPassword(...args); // "현재 비밀번호와 같은가" 확인 직후에 reset이 끼어든다
      await db.teacher.update({ where: { id: freshId }, data: { passwordHash: otherHash } });
      return same;
    });
    const res = await change(pending, NEW_PASSWORD);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("account_changed");
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true, passwordHash: otherHash });
    expect(await findActiveSession(pending)).not.toBeNull(); // 아무것도 폐기하지 않았다(그 정리는 reset의 몫이다)
  });

  it("reset으로 폐기된 세션은 그 사이에 가드를 통과했더라도 교체하지 못한다 (stale, 해시는 reset의 것 그대로)", async () => {
    const pending = await pendingSession();
    const sessionId = (await findActiveSession(pending))!.id;
    // 가드는 통과했지만 교체 함수가 교사 행을 읽기 전에 reset이 커밋된 상황을 그대로 만든다: reset 뒤에 그 세션 id로 직접 부른다.
    const issued = await resetTeacher(adminId, freshId, new Date());
    const afterReset = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(await findActiveSession(pending)).toBeNull();
    const result = await changeTemporaryPassword({ teacherId: freshId, sessionId, newPassword: NEW_PASSWORD, deviceCookie: undefined, trustDevice: false, at: new Date() });
    expect(result.kind).toBe("stale");
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toEqual(afterReset);
    expect(afterReset.mustChangePassword).toBe(true);
    expect(await verifyPasswordReal(afterReset.passwordHash, issued.tempPassword)).toBe(true);
    expect(await db.session.count({ where: { teacherId: freshId, revokedAt: null } })).toBe(0);
  });

  it("커밋 도중 실패하면 비밀번호·세션이 모두 그대로다 (원자성)", async () => {
    const pending = await pendingSession();
    const before = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    vi.mocked(record).mockRejectedValueOnce(new Error("boom"));
    expect((await change(pending, NEW_PASSWORD)).status).toBe(500);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toEqual(before);
    expect(await findActiveSession(pending)).not.toBeNull();
    expect((await change(pending, NEW_PASSWORD)).status).toBe(200); // 같은 요청을 다시 보내면 성공한다
  });

  it("로그인한 뒤 임시 비밀번호 유효기간이 지나면 401이고 아무것도 바뀌지 않는다", async () => {
    const pending = await pendingSession();
    await db.teacher.update({ where: { id: freshId }, data: { tempPasswordExpiresAt: new Date(Date.now() - 1000) } });
    const res = await change(pending, NEW_PASSWORD);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_credentials");
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true, passwordHash: tempHash });
  });

  it("교체 라우트는 추측 단계가 아니라 실패 횟수를 세지 않는다 (정책 위반이 이메일 키를 올리지 않는다)", async () => {
    const pending = await pendingSession();
    expect(await emailRow(EMAILS.fresh)).toBeNull(); // 임시 비밀번호로 로그인에 성공했으니 지워져 있다
    for (let i = 0; i < 10; i++) expect((await change(pending, "short")).status).toBe(400);
    expect((await change(pending, TEMP)).status).toBe(400);
    expect(await db.loginAttempt.count()).toBe(0);
    expect((await change(pending, NEW_PASSWORD)).status).toBe(200);
  });
});
