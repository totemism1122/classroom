import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as setupFinish } from "@/app/api/auth/teacher/setup/finish/route";
import { POST as setupStart } from "@/app/api/auth/teacher/setup/start/route";
import { POST as totpRoute } from "@/app/api/auth/teacher/totp/route";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { limitKey, recordFailure } from "@/modules/auth/rate-limit";
import { findActiveSession } from "@/modules/auth/session";
import { resetTeacher } from "@/modules/auth/teacher-accounts";
import { EMAIL_RULE } from "@/modules/auth/teacher-login";
import { encryptSecret } from "@/modules/auth/totp-secret";
import { TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import { codeFor, createTeacher, errorCode, jsonRequest, newSecret, secretFromUri, sessionOf, wrongCode, type RequestOptions } from "./teacher-fixtures";

// 리뷰 반려 항목(B1 동시 요청 우회, R2 승격 재확인, R3 finish 경합, 임시 비밀번호 만료 재확인)의 재현 테스트.
// 끼어들기가 필요한 곳은 실제 함수를 감싼 spy에서 일을 하나 더 시켜서 만든다.

vi.mock("@/modules/auth/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/rate-limit")>();
  return { ...actual, recordFailure: vi.fn(actual.recordFailure) };
});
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
let SECRET: string;
let readyId: string;
let freshId: string;
let adminId: string;

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  vi.stubEnv("TOTP_ENC_KEY", TEST_TOTP_ENC_KEY);
  passwordHash = await hashPassword(PASSWORD);
  tempHash = await hashPassword(TEMP);
});
afterAll(async () => {
  await clean();
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await clean();
  cookie.token = undefined;
  SECRET = newSecret();
  readyId = (await createTeacher({ email: EMAILS.ready, passwordHash, role: "teacher", totpSecret: SECRET })).id;
  freshId = (
    await createTeacher({ email: EMAILS.fresh, passwordHash: tempHash, role: "teacher", mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 7 * DAY) })
  ).id;
  adminId = (await createTeacher({ email: EMAILS.admin, passwordHash, role: "owner", totpSecret: newSecret() })).id;
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(record).mockReset(); // 쓰이지 않은 mockImplementationOnce도 지우고 원래 구현으로 되돌린다
  vi.mocked(recordFailure).mockReset();
});

async function clean() {
  await db.loginAttempt.deleteMany({});
  await db.auditLog.deleteMany({ where: { action: { startsWith: "teacher." } } });
  await db.teacher.deleteMany({ where: { email: { in: Object.values(EMAILS) } } });
}

type Handler = (req: Request) => Promise<Response>;
async function call(handler: Handler, path: string, opts: RequestOptions = {}) {
  cookie.token = opts.session;
  return handler(jsonRequest(path, { ip: IP, ...opts }));
}
const login = (email: string, password: string) => call(loginRoute, "/api/auth/teacher", { body: { email, password } });
const totp = (session: string, code: string) => call(totpRoute, "/api/auth/teacher/totp", { body: { code }, session });
const start = (session: string) => call(setupStart, "/api/auth/teacher/setup/start", { session });
const finish = (session: string, newPassword: string, code: string) =>
  call(setupFinish, "/api/auth/teacher/setup/finish", { body: { newPassword, code }, session });
const pendingSession = async (email: string, password: string) => {
  const res = await login(email, password);
  expect(res.status).toBe(200);
  return sessionOf(res)!;
};
const emailRow = (email: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:email", email) } });
const startUri = async (session: string) => secretFromUri(((await (await start(session)).json()) as { otpauthUri: string }).otpauthUri);
const pinToStepMiddle = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Math.floor(Date.now() / 30_000) * 30_000 + 10_000));
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tally = (statuses: number[]) => statuses.reduce<Record<number, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});

describe("B1: TOTP 5회 잠금은 동시 요청으로 우회되지 않는다 (검증 전 선차감)", () => {
  // 비밀번호 단계 성공이 이메일 키를 1 올려 두므로 TOTP·finish 검증은 최대 MAX - 1번이다.
  const VERIFIED = MAX - 1;

  it("pending 세션 하나로 틀린 코드 40개를 동시에 보내도 검증은 4번뿐이고 나머지는 429다", async () => {
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    const wrong = wrongCode(SECRET);
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => totp(pending, wrong)))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: VERIFIED, 429: 40 - VERIFIED });
    // 잠긴 뒤에는 맞는 코드도 거부된다
    expect((await totp(pending, codeFor(SECRET))).status).toBe(429);
    expect(await db.session.count({ where: { teacherId: readyId, mfaPending: false } })).toBe(0);
  });

  it("setup/finish도 같다: 틀린 코드 40개 동시 → 401은 4개, 나머지 429", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = await startUri(pending);
    const wrong = wrongCode(secret);
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => finish(pending, NEW_PASSWORD, wrong)))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: VERIFIED, 429: 40 - VERIFIED });
    expect((await finish(pending, NEW_PASSWORD, codeFor(secret))).status).toBe(429);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).mustChangePassword).toBe(true);
  });

  it("한도 안의 마지막(5번째) 시도가 맞으면 성공하고 기록이 지워진다", async () => {
    const pending = await pendingSession(EMAILS.ready, PASSWORD); // 1번째
    for (let i = 0; i < MAX - 2; i++) expect((await totp(pending, wrongCode(SECRET))).status).toBe(401);
    expect((await totp(pending, codeFor(SECRET))).status).toBe(200);
    expect(await emailRow(EMAILS.ready)).toBeNull();
    // 잠금 audit은 실패로 한도에 닿았을 때만 남긴다 (성공한 5번째 시도는 남기지 않는다)
    expect(await db.auditLog.count({ where: { action: "teacher.login.locked" } })).toBe(0);
  });

  it("5번째 시도가 틀리면 그 순간 잠기고 audit은 한 번만 남는다", async () => {
    const pending = await pendingSession(EMAILS.ready, PASSWORD); // 1번째
    for (let i = 0; i < VERIFIED; i++) expect((await totp(pending, wrongCode(SECRET))).status).toBe(401);
    expect((await totp(pending, wrongCode(SECRET))).status).toBe(429);
    expect(await db.auditLog.count({ where: { action: "teacher.login.locked" } })).toBe(1);
  });

  it("형식이 틀린 코드(6자리 숫자가 아님)는 검증에 들어가지 않으므로 세지 않는다", async () => {
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    for (const code of ["abc", "12345", "1234567", "12 34", "ＡＢＣＤＥＦ"]) {
      expect((await totp(pending, code)).status, code).toBe(401);
    }
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1); // 비밀번호 단계 성공분뿐
  });

  it("finish의 정책 위반·현재 비밀번호와 동일은 선차감하지 않는다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = await startUri(pending);
    expect((await finish(pending, "short", codeFor(secret))).status).toBe(400);
    expect((await finish(pending, TEMP, codeFor(secret))).status).toBe(400);
    expect((await emailRow(EMAILS.fresh))?.failCount).toBe(1); // 비밀번호 단계 성공분뿐
  });
});

describe("R2: 승격 트랜잭션은 교사 행을 잠그고 다시 확인한다", () => {
  /**
   * 승격 트랜잭션 안에서 새 정식 세션을 만든 직후(audit 기록 시점, 아직 커밋 전)에 reset을 동시에 시작시킨다.
   * 교사 행 잠금이 없으면 reset이 먼저 커밋되고, 아직 커밋되지 않은 새 세션을 보지 못해 폐기에서 빠진다.
   */
  function resetDuringPromotion(teacherId: string) {
    let resetting: Promise<unknown> | undefined;
    const actualRecord = vi.mocked(record).getMockImplementation()!;
    vi.mocked(record).mockImplementationOnce(async (...args) => {
      resetting = resetTeacher(adminId, teacherId, new Date());
      await delay(400);
      return actualRecord(...args);
    });
    return () => resetting;
  }

  it("TOTP 승격과 reset이 겹쳐도 새 정식 세션이 살아남지 않는다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    const getReset = resetDuringPromotion(readyId);
    const res = await totp(pending, codeFor(SECRET));
    await getReset();
    // 승격이 먼저 커밋됐더라도(200) reset이 그 뒤에 세션을 모두 폐기해야 한다
    const full = sessionOf(res);
    if (full) expect(await findActiveSession(full)).toBeNull();
    expect(await db.session.count({ where: { teacherId: readyId, revokedAt: null } })).toBe(0);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: readyId } })).totpSecretEnc).toBeNull();
  });

  it("setup/finish 승격과 reset이 겹쳐도 새 정식 세션이 살아남지 않는다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = await startUri(pending);
    const getReset = resetDuringPromotion(freshId);
    const res = await finish(pending, NEW_PASSWORD, codeFor(secret));
    await getReset();
    const full = sessionOf(res);
    if (full) expect(await findActiveSession(full)).toBeNull();
    expect(await db.session.count({ where: { teacherId: freshId, revokedAt: null } })).toBe(0);
    const row = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(row).toMatchObject({ mustChangePassword: true, totpSecretEnc: null });
  });

  it("검증한 뒤 TOTP 비밀이 바뀌었으면(세션은 그대로여도) 승격하지 않는다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    const real = vi.mocked(recordFailure).getMockImplementation()!;
    vi.mocked(recordFailure).mockImplementationOnce(async (...args) => {
      // 교사 행을 읽은 뒤, 검증 전에 다른 곳에서 비밀을 바꿔 놓는다(세션은 폐기하지 않는다)
      await db.teacher.update({ where: { id: readyId }, data: { totpSecretEnc: encryptSecret(newSecret(), readyId) } });
      return real(...args);
    });
    const res = await totp(pending, codeFor(SECRET));
    expect(res.status).toBe(401);
    expect(await db.session.count({ where: { teacherId: readyId, mfaPending: false } })).toBe(0);
    expect(await findActiveSession(pending)).toMatchObject({ mfaPending: true });
  });

  it("검증한 뒤 교사가 비활성화되었으면(세션은 그대로여도) 승격하지 않는다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    const real = vi.mocked(recordFailure).getMockImplementation()!;
    vi.mocked(recordFailure).mockImplementationOnce(async (...args) => {
      await db.teacher.update({ where: { id: readyId }, data: { disabledAt: new Date() } });
      return real(...args);
    });
    expect((await totp(pending, codeFor(SECRET))).status).toBe(401);
    expect(await db.session.count({ where: { teacherId: readyId, mfaPending: false } })).toBe(0);
  });
});

describe("R3: finish는 검증한 pending 비밀이 그대로일 때만 확정한다", () => {
  it("검증과 커밋 사이에 start가 다시 불리면 409 setup_changed이고 아무것도 확정되지 않는다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const first = await startUri(pending);
    const real = vi.mocked(recordFailure).getMockImplementation()!;
    let second = "";
    vi.mocked(recordFailure).mockImplementationOnce(async (...args) => {
      second = await startUri(pending); // 교사 행을 읽은 뒤 pending 비밀이 바뀐다
      return real(...args);
    });
    const res = await finish(pending, NEW_PASSWORD, codeFor(first));
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("setup_changed");
    expect(second).not.toBe(first);
    const row = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(row).toMatchObject({ mustChangePassword: true, totpSecretEnc: null, passwordHash: tempHash });
    expect(row.totpPendingSecretEnc).not.toBeNull();
    expect(await findActiveSession(pending)).toMatchObject({ mfaPending: true });
    // 새 비밀로는 계속 진행할 수 있다
    expect((await finish(pending, NEW_PASSWORD, codeFor(second))).status).toBe(200);
  });
});

describe("임시 비밀번호 만료는 setup 단계에서도 확인한다", () => {
  it("로그인 뒤 만료 시각이 지나면 start·finish 모두 401이고 아무것도 바뀌지 않는다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = await startUri(pending);
    await db.teacher.update({ where: { id: freshId }, data: { tempPasswordExpiresAt: new Date(Date.now() - 1000) } });
    expect((await start(pending)).status).toBe(401);
    const res = await finish(pending, NEW_PASSWORD, codeFor(secret));
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_credentials");
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true, passwordHash: tempHash });
  });
});

describe("비밀번호 단계도 검증 전에 이메일 키를 먼저 올린다 (선차감)", () => {
  it("같은 이메일로 틀린 비밀번호 40개를 동시에 보내면 검증은 5번뿐이고 나머지는 해시 없이 429다", async () => {
    vi.mocked(verifyPassword).mockClear();
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => login(EMAILS.ready, "wrong-password-here")))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: MAX, 429: 40 - MAX });
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(MAX);
    // 잠긴 뒤에는 맞는 비밀번호도 해시 없이 거부된다
    vi.mocked(verifyPassword).mockClear();
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(429);
    expect(vi.mocked(verifyPassword)).not.toHaveBeenCalled();
  });

  it("없는 이메일도 같다: 동시 40개 → 401은 5개", async () => {
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => login("th-nobody@example.test", "wrong-password-here")))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: MAX, 429: 40 - MAX });
  });

  it("4번 틀린 뒤 맞는 비밀번호는 5번째 선차감에서 잠기므로 세션 없이 429 + Retry-After이고 잠금 audit이 1건 남는다", async () => {
    for (let i = 0; i < MAX - 1; i++) expect((await login(EMAILS.ready, "wrong-password-here")).status).toBe(401);
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("too_many_attempts");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(sessionOf(res)).toBeUndefined();
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "teacher.login.locked" } })).toBe(1);
  });

  it("정상 흐름(비밀번호 → TOTP)은 그대로 통과하고, 성공 뒤 카운트는 0이다", async () => {
    pinToStepMiddle();
    const pending = await pendingSession(EMAILS.ready, PASSWORD);
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1); // 비밀번호 단계는 성공해도 지우지 않는다
    expect((await totp(pending, codeFor(SECRET))).status).toBe(200);
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("정상 로그인 여러 명이 동시에 들어와도 한 사람의 흐름은 깨지지 않는다", async () => {
    pinToStepMiddle();
    const [a, b] = await Promise.all([login(EMAILS.ready, PASSWORD), login(EMAILS.admin, PASSWORD)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await totp(sessionOf(a)!, codeFor(SECRET))).status).toBe(200);
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("형식 오류(400)는 세지 않는다", async () => {
    for (const raw of ["not json", "{}", JSON.stringify({ email: EMAILS.ready }), JSON.stringify({ email: EMAILS.ready, password: "" })]) {
      expect((await call(loginRoute, "/api/auth/teacher", { raw })).status, raw).toBe(400);
    }
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("IP 키는 실패했을 때만 센다 (성공한 로그인은 IP 행을 만들지 않는다)", async () => {
    await pendingSession(EMAILS.ready, PASSWORD);
    expect(await db.loginAttempt.count()).toBe(1); // 이메일 행 하나
    await login(EMAILS.ready, "wrong-password-here");
    expect(await db.loginAttempt.count()).toBe(2);
  });
});
