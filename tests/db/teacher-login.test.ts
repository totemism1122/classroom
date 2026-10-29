import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as setupFinish } from "@/app/api/auth/teacher/setup/finish/route";
import { POST as setupStart } from "@/app/api/auth/teacher/setup/start/route";
import { POST as totpRoute } from "@/app/api/auth/teacher/totp/route";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { normalizeIp } from "@/modules/auth/request-info";
import { LOCK_MS, limitKey } from "@/modules/auth/rate-limit";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { decryptSecret, encryptSecret } from "@/modules/auth/totp-secret";
import { TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import {
  codeFor,
  createTeacher,
  errorCode,
  jsonRequest,
  newSecret,
  secretFromUri,
  sessionOf,
  setCookie,
  wrongCode,
  type RequestOptions,
} from "./teacher-fixtures";

// 해시 호출 횟수와 audit 실패를 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/password")>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return { ...actual, record: vi.fn(actual.record) };
});
// 가드(requireMfaPending 등)가 읽는 쿠키를 변수로 준다. 로그인 라우트는 Cookie 헤더를 직접 읽는다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const PASSWORD = "Correct-Horse-Battery-9";
const TEMP = "Tmp-Pass-Abcdefgh2";
const NEW_PASSWORD = "A-brand-new-password-77";
const IP = "203.0.113.9";
const EMAILS = { ready: "tl-ready@example.test", fresh: "tl-fresh@example.test", plain: "tl-plain@example.test" };
const DAY = 24 * 3600_000;

let passwordHash: string;
let tempHash: string;
let SECRET: string;
let readyId: string;
let freshId: string;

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
  vi.mocked(verifyPassword).mockClear();
  vi.mocked(record).mockClear();
  SECRET = newSecret();
  // ready: TOTP까지 등록한 교사. fresh: 임시 비밀번호로 막 초대된 교사(설정 필요). plain: TOTP 없는 교사(must_change 아님).
  readyId = (await createTeacher({ email: EMAILS.ready, passwordHash, totpSecret: SECRET })).id;
  freshId = (
    await createTeacher({
      email: EMAILS.fresh,
      passwordHash: tempHash,
      role: "teacher",
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() + 7 * DAY),
    })
  ).id;
  await createTeacher({ email: EMAILS.plain, passwordHash });
});
afterEach(() => vi.useRealTimers());

async function clean() {
  await db.loginAttempt.deleteMany({});
  await db.auditLog.deleteMany({ where: { action: { startsWith: "teacher." } } });
  await db.teacher.deleteMany({ where: { email: { in: Object.values(EMAILS) } } }); // 세션은 FK Cascade
}

type Handler = (req: Request, ctx?: never) => Promise<Response>;
async function call(handler: Handler, path: string, opts: RequestOptions = {}) {
  cookie.token = opts.session;
  return handler(jsonRequest(path, { ip: IP, ...opts }));
}
const login = (email: string, password: string, opts: RequestOptions = {}) =>
  call(loginRoute, "/api/auth/teacher", { body: { email, password }, ...opts });
const totp = (session: string | undefined, code: string, opts: RequestOptions = {}) =>
  call(totpRoute, "/api/auth/teacher/totp", { body: { code }, session, ...opts });
const start = (session: string | undefined) => call(setupStart, "/api/auth/teacher/setup/start", { session });
const finish = (session: string | undefined, newPassword: string, code: string, opts: RequestOptions = {}) =>
  call(setupFinish, "/api/auth/teacher/setup/finish", { body: { newPassword, code }, session, ...opts });
const me = (session: string | undefined) => {
  cookie.token = session;
  return adminMe();
};

/** 비밀번호 단계를 통과한 mfa_pending 세션 토큰 */
async function pendingSession(email = EMAILS.ready, password = PASSWORD) {
  const res = await login(email, password);
  expect(res.status).toBe(200);
  return sessionOf(res)!;
}
/** 정식 세션 토큰 (TOTP까지 통과) */
async function fullSession() {
  const res = await totp(await pendingSession(), codeFor(SECRET));
  expect(res.status).toBe(200);
  return sessionOf(res)!;
}
const emailRow = (email: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:email", email) } });
const stepOfNow = () => Math.floor(Date.now() / 1000 / 30);
/** 가짜 시계를 현재 TOTP step의 중간(시작 후 10초)으로 고정한다 */
const pinToStepMiddle = () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Math.floor(Date.now() / 30_000) * 30_000 + 10_000));
};
const timeTravel = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + ms));
};

describe("비밀번호 단계 (POST /api/auth/teacher)", () => {
  it("성공하면 mfa_pending 세션만 생기고 next는 totp, 쿠키 Max-Age는 10분이다", async () => {
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "totp" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const line = setCookie(res, "__Host-classroom_session")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=600", "Path=/"]));
    expect(await findActiveSession(sessionOf(res)!)).toMatchObject({ teacherId: readyId, mfaPending: true });
  });

  it("비밀번호만으로는 admin 가드를 통과할 수 없다 (mfa_pending은 403)", async () => {
    const pending = await pendingSession();
    expect((await me(pending)).status).toBe(403);
    expect((await me(undefined)).status).toBe(401);
  });

  it("이메일은 앞뒤 공백과 대소문자를 무시한다", async () => {
    for (const email of ["TL-Ready@Example.TEST", "  tl-ready@example.test  "]) {
      const res = await login(email, PASSWORD);
      expect(res.status, email).toBe(200);
    }
  });

  it("없는 이메일과 틀린 비밀번호는 응답이 같고, 둘 다 해시 검증을 한 번 한다", async () => {
    const unknown = await login("tl-nobody@example.test", PASSWORD);
    const unknownBody = await unknown.text();
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
    vi.mocked(verifyPassword).mockClear();
    const wrong = await login(EMAILS.ready, "wrong-password-here");
    const wrongBody = await wrong.text();
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(1);
    expect(unknown.status).toBe(401);
    expect([wrong.status, wrongBody]).toEqual([unknown.status, unknownBody]);
    expect(JSON.parse(wrongBody)).toEqual({ error: { code: "invalid_credentials", message: expect.any(String) } });
    expect(setCookie(wrong, "__Host-classroom_session")).toBeUndefined();
  });

  it("설정이 필요한 교사(임시 비밀번호·TOTP 없음)는 next가 setup이다", async () => {
    const fresh = await login(EMAILS.fresh, TEMP);
    expect(await fresh.json()).toEqual({ next: "setup" });
    const plain = await login(EMAILS.plain, PASSWORD);
    expect(await plain.json()).toEqual({ next: "setup" });
  });

  it("비활성 교사는 일반 실패와 같은 401이고 세션을 만들지 않는다", async () => {
    await db.teacher.update({ where: { id: readyId }, data: { disabledAt: new Date() } });
    const res = await login(EMAILS.ready, PASSWORD);
    const reference = await login("tl-nobody@example.test", PASSWORD);
    expect([res.status, await res.text()]).toEqual([reference.status, await reference.text()]);
    expect(await db.session.count({ where: { teacherId: readyId } })).toBe(0);
  });

  it("임시 비밀번호는 7일이 지나면 일반 실패와 같은 401이다 (그 전에는 통과)", async () => {
    expect((await login(EMAILS.fresh, TEMP)).status).toBe(200);
    timeTravel(7 * DAY + 5 * 60_000); // 발급 후 7일 + 5분 (초대 시각은 테스트 시작 시점 + 7일)
    const res = await login(EMAILS.fresh, TEMP);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_credentials");
  });

  it("기존 세션 쿠키가 실려 오면 성공할 때 폐기한다 (세션 고정 방지)", async () => {
    const old = await pendingSession();
    const res = await login(EMAILS.ready, PASSWORD, { session: old });
    expect(res.status).toBe(200);
    expect(await findActiveSession(old)).toBeNull();
    expect(await findActiveSession(sessionOf(res)!)).not.toBeNull();
  });

  it("요청 검증 순서: CSRF 403 → 415 → 413 → 400", async () => {
    expect((await login(EMAILS.ready, PASSWORD, { origin: "https://evil.test" })).status).toBe(403);
    expect((await login(EMAILS.ready, PASSWORD, { secFetchSite: "cross-site" })).status).toBe(403);
    expect((await login(EMAILS.ready, PASSWORD, { origin: "https://evil.test", contentType: "text/plain" })).status).toBe(403);
    expect((await login(EMAILS.ready, PASSWORD, { contentType: "text/plain" })).status).toBe(415);
    expect((await login(EMAILS.ready, PASSWORD, { contentType: null })).status).toBe(415);
    expect((await call(loginRoute, "/api/auth/teacher", { raw: JSON.stringify({ email: EMAILS.ready, password: "x".repeat(5000) }) })).status).toBe(413);
    for (const raw of ["not json", "[]", "null", "{}", JSON.stringify({ email: EMAILS.ready }), JSON.stringify({ email: 1, password: "x" }), JSON.stringify({ email: "", password: "x" }), JSON.stringify({ email: EMAILS.ready, password: "" })]) {
      expect((await call(loginRoute, "/api/auth/teacher", { raw })).status, raw).toBe(400);
    }
    // 어느 경우에도 실패 횟수를 세지 않는다
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });
});

describe("잠금 (이메일 5회/15분, 비밀번호·TOTP 실패 합산)", () => {
  it("비밀번호 5회 실패 뒤에는 맞는 비밀번호도 429 + Retry-After이고, 15분 뒤 풀린다", async () => {
    for (let i = 0; i < 5; i++) expect((await login(EMAILS.ready, "wrong-password-here")).status).toBe(401);
    const locked = await login(EMAILS.ready, PASSWORD);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(locked.headers.get("retry-after"))).toBeLessThanOrEqual(LOCK_MS / 1000);
    expect(await errorCode(locked)).toBe("too_many_attempts");

    timeTravel(LOCK_MS + 1000);
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(200);
  });

  it("비밀번호 실패 3회 + 비밀번호 성공 1회(세어 둠) + TOTP 실패 1회 = 5회로 합산해 잠근다", async () => {
    for (let i = 0; i < 3; i++) await login(EMAILS.ready, "wrong-password-here");
    const pending = await pendingSession(); // 4번째
    expect((await totp(pending, wrongCode(SECRET))).status).toBe(401); // 5번째 → 잠금
    const locked = await totp(pending, codeFor(SECRET)); // 맞는 코드도 잠금
    expect(locked.status).toBe(429);
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(429);
  });

  it("비밀번호 단계 성공은 세어 둔 횟수를 지우지 않는다 (TOTP 무제한 추측 방지)", async () => {
    for (let i = 0; i < 3; i++) await login(EMAILS.ready, "wrong-password-here");
    const pending = await pendingSession(); // 4번째
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(4);
    expect((await totp(pending, wrongCode(SECRET))).status).toBe(401); // 5번째 → 잠금
    expect((await totp(pending, codeFor(SECRET))).status).toBe(429);
  });

  it("TOTP까지 통과하면 그 이메일의 실패 기록을 지운다", async () => {
    await login(EMAILS.ready, "wrong-password-here");
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1);
    await fullSession();
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("잠금은 이메일 단위다 (다른 교사는 영향 없음)", async () => {
    for (let i = 0; i < 5; i++) await login(EMAILS.ready, "wrong-password-here");
    expect((await login(EMAILS.plain, PASSWORD)).status).toBe(200);
  });

  it("없는 이메일도 같은 규칙으로 잠긴다 (계정 존재 여부가 드러나지 않는다)", async () => {
    for (let i = 0; i < 5; i++) expect((await login("tl-nobody@example.test", "x-wrong-password")).status).toBe(401);
    expect((await login("tl-nobody@example.test", "x-wrong-password")).status).toBe(429);
  });

  it("IP 상한(200회)에 걸린 IP는 다른 이메일도 막는다", async () => {
    await db.loginAttempt.create({
      data: { key: limitKey("teacher:ip", normalizeIp(IP)), failCount: 200, windowStartedAt: new Date(), lockedUntil: new Date(Date.now() + LOCK_MS) },
    });
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(429);
    expect((await login(EMAILS.ready, PASSWORD, { ip: "198.51.100.4" })).status).toBe(200);
  });

  it("잠금이 걸리는 순간 한 번만 audit(teacher.login.locked)에 남기고 입력값은 싣지 않는다", async () => {
    for (let i = 0; i < 7; i++) await login(EMAILS.ready, "wrong-password-here");
    const rows = await db.auditLog.findMany({ where: { action: "teacher.login.locked" } });
    expect(rows.map((r) => r.meta)).toEqual([{ scope: "email" }]);
    expect(JSON.stringify(rows)).not.toContain(EMAILS.ready);
  });

  it("limit 행의 키는 해시라서 이메일·IP 원문이 없다", async () => {
    await login(EMAILS.ready, "wrong-password-here");
    const keys = (await db.loginAttempt.findMany()).map((r) => r.key);
    expect(keys.length).toBe(2);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("TOTP 단계 (POST /api/auth/teacher/totp)", () => {
  it("맞는 코드면 정식 세션(8시간)으로 바뀌고 pending 세션은 폐기된다", async () => {
    const pending = await pendingSession();
    const res = await totp(pending, codeFor(SECRET));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const line = setCookie(res, "__Host-classroom_session")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=28800", "Path=/"]));

    expect(await findActiveSession(pending)).toBeNull();
    const full = sessionOf(res)!;
    expect(await findActiveSession(full)).toMatchObject({ teacherId: readyId, mfaPending: false });
    expect((await me(full)).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "teacher.login", actorId: readyId } })).toBe(1);
  });

  it("틀린 코드는 401 invalid_totp이고 정식 세션을 만들지 않는다 (pending은 그대로)", async () => {
    const pending = await pendingSession();
    const res = await totp(pending, wrongCode(SECRET));
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_totp");
    expect(setCookie(res, "__Host-classroom_session")).toBeUndefined();
    expect(await findActiveSession(pending)).toMatchObject({ mfaPending: true });
    expect(await db.session.count({ where: { teacherId: readyId, mfaPending: false } })).toBe(0);
  });

  it("같은 step의 코드는 다시 쓸 수 없다 (다른 pending 세션이어도)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Math.floor(Date.now() / 30_000) * 30_000 + 5_000)); // step 안쪽 5초
    const code = codeFor(SECRET);
    const first = await pendingSession();
    const second = await pendingSession();
    expect((await totp(first, code)).status).toBe(200);
    const replay = await totp(second, code);
    expect(replay.status).toBe(401);
    expect(await errorCode(replay)).toBe("invalid_totp");
    expect(await findActiveSession(second)).toMatchObject({ mfaPending: true });
    // 재사용 시도도 실패 횟수로 센다
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1);
    // 다음 step의 코드는 통과한다
    vi.setSystemTime(Date.now() + 30_000);
    expect((await totp(second, codeFor(SECRET))).status).toBe(200);
  });

  it("동시에 같은 코드를 두 번 보내면 하나만 성공한다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Math.floor(Date.now() / 30_000) * 30_000 + 5_000));
    const code = codeFor(SECRET);
    const [a, b] = [await pendingSession(), await pendingSession()];
    const results = await Promise.all([totp(a, code), totp(b, code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("±1 step의 코드는 통과하고 2 step 떨어진 코드는 거부한다 (시계 주입)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Math.floor(Date.now() / 30_000) * 30_000 + 5_000;
    vi.setSystemTime(base);
    const pending = await pendingSession();
    expect((await totp(pending, codeFor(SECRET, new Date(base - 60_000)))).status).toBe(401); // -2
    expect((await totp(pending, codeFor(SECRET, new Date(base + 60_000)))).status).toBe(401); // +2
    expect((await totp(pending, codeFor(SECRET, new Date(base - 30_000)))).status).toBe(200); // -1
    const another = await pendingSession();
    expect((await totp(another, codeFor(SECRET, new Date(base + 30_000)))).status).toBe(200); // +1
  });

  it("세션이 없으면 401, 정식 교사 세션이면 403이다", async () => {
    expect((await totp(undefined, codeFor(SECRET))).status).toBe(401);
    const full = await fullSession();
    expect((await totp(full, codeFor(SECRET))).status).toBe(403);
  });

  it("학생 세션은 403이다", async () => {
    const world = await db.schoolYear.create({ data: { year: 2092, startsOn: new Date("2092-03-02"), endsOn: new Date("2093-02-28") } });
    const course = await db.course.create({ data: { schoolYearId: world.id, teacherId: readyId, subject: "수학", grade: 1, classNo: 1 } });
    const student = await db.student.create({ data: { courseId: course.id, number: 1, codeHash: "tl-student-hash", codeIssuedAt: new Date() } });
    try {
      const { token } = await createSession({ studentId: student.id });
      expect((await totp(token, codeFor(SECRET))).status).toBe(403);
    } finally {
      await db.session.deleteMany({ where: { studentId: student.id } });
      await db.student.delete({ where: { id: student.id } });
      await db.course.delete({ where: { id: course.id } });
      await db.schoolYear.delete({ where: { id: world.id } });
    }
  });

  it("10분이 지난 pending 세션은 401이다", async () => {
    const pending = await pendingSession();
    timeTravel(11 * 60_000);
    expect((await totp(pending, codeFor(SECRET))).status).toBe(401);
  });

  it("설정을 마치지 않은 교사는 TOTP 경로로 정식 세션을 받을 수 없다 (403 setup_required)", async () => {
    // fresh: 임시 비밀번호 교사. DB에 TOTP 비밀을 직접 넣어도(must_change_password 때문에) 거부된다.
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const withoutSecret = await totp(pending, "123456");
    expect(withoutSecret.status).toBe(403);
    expect(await errorCode(withoutSecret)).toBe("setup_required");

    const secret = newSecret();
    await db.teacher.update({ where: { id: freshId }, data: { totpSecretEnc: encryptSecret(secret, freshId), totpEnabledAt: new Date() } });
    expect((await totp(pending, codeFor(secret))).status).toBe(403);

    const plainPending = await pendingSession(EMAILS.plain);
    expect((await totp(plainPending, "123456")).status).toBe(403);
    expect(await db.session.count({ where: { teacherId: { in: [freshId] }, mfaPending: false } })).toBe(0);
    // 403은 실패 횟수로 세지 않는다 (세어진 것은 비밀번호 단계 성공 한 번뿐)
    expect((await emailRow(EMAILS.fresh))?.failCount).toBe(1);
  });

  it("본문 오류: 415 · 413 · 400, 비활성 교사의 pending 세션은 403", async () => {
    const pending = await pendingSession();
    expect((await totp(pending, "123456", { contentType: "text/plain" })).status).toBe(415);
    expect((await call(totpRoute, "/api/auth/teacher/totp", { session: pending, raw: JSON.stringify({ code: "1".repeat(5000) }) })).status).toBe(413);
    expect((await call(totpRoute, "/api/auth/teacher/totp", { session: pending, raw: "{}" })).status).toBe(400);
    expect((await totp(pending, "123456", { origin: "https://evil.test" })).status).toBe(403);
    await db.teacher.update({ where: { id: readyId }, data: { disabledAt: new Date() } });
    expect((await totp(pending, codeFor(SECRET))).status).toBe(403);
  });

  it("DB에는 TOTP 비밀 평문이 없다 (암호문 v1.*만, 교사 id가 AAD)", async () => {
    const row = await db.teacher.findUniqueOrThrow({ where: { id: readyId } });
    expect(row.totpSecretEnc).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(decryptSecret(row.totpSecretEnc!, readyId)).toBe(SECRET);
    expect(() => decryptSecret(row.totpSecretEnc!, freshId)).toThrow();
    await fullSession();
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(SECRET);
  });
});

describe("첫 로그인 설정 (setup/start · setup/finish)", () => {
  it("임시 비밀번호 → setup → 정식 세션 → 새 비밀번호로 재로그인", async () => {
    pinToStepMiddle(); // step 경계를 넘나들지 않게 시계를 고정한다
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const startRes = await start(pending);
    expect(startRes.status).toBe(200);
    const { otpauthUri } = (await startRes.json()) as { otpauthUri: string };
    expect(otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret = secretFromUri(otpauthUri);

    // 저장된 것은 암호문이고 평문 비밀은 DB 어디에도 없다
    const pendingRow = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(pendingRow.totpPendingSecretEnc).toMatch(/^v1\./);
    expect(JSON.stringify(pendingRow)).not.toContain(secret);
    expect(pendingRow.totpSecretEnc).toBeNull();

    const res = await finish(pending, NEW_PASSWORD, codeFor(secret));
    expect(res.status).toBe(200);
    const line = setCookie(res, "__Host-classroom_session")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["Max-Age=28800", "HttpOnly", "Secure"]));
    const full = sessionOf(res)!;
    expect((await me(full)).status).toBe(200);
    expect(await findActiveSession(pending)).toBeNull();

    // 한 트랜잭션으로 모두 확정됐다
    const done = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(done).toMatchObject({ mustChangePassword: false, tempPasswordExpiresAt: null, totpPendingSecretEnc: null });
    expect(done.totpEnabledAt).not.toBeNull();
    expect(decryptSecret(done.totpSecretEnc!, freshId)).toBe(secret);
    expect(await verifyPasswordReal(done.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(await verifyPasswordReal(done.passwordHash, TEMP)).toBe(false);
    expect(await db.auditLog.findMany({ where: { actorId: freshId }, select: { action: true }, orderBy: { action: "asc" } })).toEqual([
      { action: "teacher.login" },
      { action: "teacher.setup" },
    ]);

    // 임시 비밀번호는 더 이상 통과하지 않고, 새 비밀번호는 next가 totp다
    expect((await login(EMAILS.fresh, TEMP)).status).toBe(401);
    await db.loginAttempt.deleteMany({ where: { key: limitKey("teacher:email", EMAILS.fresh) } }); // 잠금 기록만 지운다(TOTP step 소비 기록은 남긴다)
    const again = await login(EMAILS.fresh, NEW_PASSWORD);
    expect(await again.json()).toEqual({ next: "totp" });

    // 설정에 쓴 코드의 step은 이미 소비됐다 (같은 코드 재사용 거부)
    expect((await totp(sessionOf(again)!, codeFor(secret))).status).toBe(401);
    vi.setSystemTime(Date.now() + 30_000);
    expect((await totp(sessionOf(again)!, codeFor(secret))).status).toBe(200);
  });

  it("start를 다시 부르면 비밀이 새로 만들어져 앞의 비밀은 무효가 된다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const first = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    const second = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    expect(second).not.toBe(first);
    const stale = await finish(pending, NEW_PASSWORD, codeFor(first));
    expect(stale.status).toBe(401);
    expect(await errorCode(stale)).toBe("invalid_totp");
    expect((await finish(pending, NEW_PASSWORD, codeFor(second))).status).toBe(200);
  });

  it("비밀번호 정책 위반은 400이고 TOTP 코드도 실패 횟수도 쓰지 않는다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    const short = await finish(pending, "short-pass1", codeFor(secret)); // 11자
    expect(short.status).toBe(400);
    expect(await errorCode(short)).toBe("invalid_password");
    const same = await finish(pending, TEMP, codeFor(secret)); // 임시 비밀번호 그대로
    expect(same.status).toBe(400);
    expect((await emailRow(EMAILS.fresh))?.failCount).toBe(1); // 비밀번호 단계 성공분뿐
    const row = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(row).toMatchObject({ mustChangePassword: true, passwordHash: tempHash });
    // 같은 코드로 바로 성공할 수 있다 (코드가 소비되지 않았다)
    expect((await finish(pending, NEW_PASSWORD, codeFor(secret))).status).toBe(200);
  });

  it("TOTP가 틀리면 401이고 실패 횟수에 합산되어 5회째에 잠긴다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    // 비밀번호 단계 성공이 1회로 세어져 있으므로 틀린 코드는 4번까지 검증되고 5번째 시도는 해시·검증 없이 429다
    for (let i = 0; i < 4; i++) expect((await finish(pending, NEW_PASSWORD, wrongCode(secret))).status).toBe(401);
    expect((await finish(pending, NEW_PASSWORD, codeFor(secret))).status).toBe(429);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).mustChangePassword).toBe(true);
  });

  it("start 전에 finish하면 409", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const res = await finish(pending, NEW_PASSWORD, "123456");
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("setup_not_started");
  });

  it("이미 설정을 마친 교사는 start·finish 모두 403이다 (비밀번호만으로 TOTP를 바꿀 수 없다)", async () => {
    const pending = await pendingSession(); // ready: TOTP 등록 완료
    expect((await start(pending)).status).toBe(403);
    const attacker = newSecret();
    expect((await finish(pending, NEW_PASSWORD, codeFor(attacker))).status).toBe(403);
    const row = await db.teacher.findUniqueOrThrow({ where: { id: readyId } });
    expect(decryptSecret(row.totpSecretEnc!, readyId)).toBe(SECRET);
    expect(row.totpPendingSecretEnc).toBeNull();
  });

  it("정식 세션·무세션은 setup 경로에서 403·401이다", async () => {
    const full = await fullSession();
    expect((await start(full)).status).toBe(403);
    expect((await finish(full, NEW_PASSWORD, "123456")).status).toBe(403);
    expect((await start(undefined)).status).toBe(401);
    expect((await finish(undefined, NEW_PASSWORD, "123456")).status).toBe(401);
  });

  it("설정을 마치면 그 교사의 다른 세션은 모두 폐기된다", async () => {
    const other = (await createSession({ teacherId: freshId, mfaPending: true })).token;
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    expect((await finish(pending, NEW_PASSWORD, codeFor(secret))).status).toBe(200);
    expect(await findActiveSession(other)).toBeNull();
  });

  it("커밋 도중 실패하면 비밀번호·TOTP·세션이 모두 그대로다 (원자성)", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    const before = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    vi.mocked(record).mockRejectedValueOnce(new Error("boom"));
    const res = await finish(pending, NEW_PASSWORD, codeFor(secret));
    expect(res.status).toBe(500);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toEqual(before);
    expect(await findActiveSession(pending)).toMatchObject({ mfaPending: true });
    expect(await db.loginAttempt.count({ where: { key: limitKey("teacher:totp-used", `${freshId}:${stepOfNow()}`) } })).toBe(0);
    // 같은 코드로 다시 시도하면 성공한다
    expect((await finish(pending, NEW_PASSWORD, codeFor(secret))).status).toBe(200);
  });

  it("DB·audit에 새 비밀번호·임시 비밀번호·TOTP 비밀·otpauth 평문이 없다", async () => {
    const pending = await pendingSession(EMAILS.fresh, TEMP);
    const uri = ((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri;
    const secret = secretFromUri(uri);
    await finish(pending, NEW_PASSWORD, codeFor(secret));
    const dump = JSON.stringify({
      teachers: await db.teacher.findMany(),
      audit: await db.auditLog.findMany(),
      attempts: await db.loginAttempt.findMany(),
      sessions: await db.session.findMany(),
    });
    for (const needle of [NEW_PASSWORD, TEMP, secret, uri, "otpauth://"]) expect(dump).not.toContain(needle);
  });
});

// 모킹된 verifyPassword와 무관하게 실제 검증을 한다
async function verifyPasswordReal(hash: string, password: string) {
  const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
  return actual.verifyPassword(hash, password);
}
