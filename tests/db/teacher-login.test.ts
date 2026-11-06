import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as passwordRoute } from "@/app/api/auth/teacher/password/route";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { normalizeIp } from "@/modules/auth/request-info";
import { LOCK_MS, limitKey } from "@/modules/auth/rate-limit";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, jsonRequest, sessionOf, setCookie, type RequestOptions } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher } from "./support/builders";
import { resetRows } from "./support/reset";

// 교사 로그인(ADR 0014, 0021): 이메일·비밀번호가 맞으면 곧바로 정식 세션이다(2차 인증 없음).
// 임시 비밀번호 교사는 세션을 받지만 교체 전에는 교사 화면·API(requireTeacher)가 403이고 비밀번호 교체 라우트만 쓸 수 있다.

// 해시 호출 횟수와 audit 실패를 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/password")>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return { ...actual, record: vi.fn(actual.record) };
});
// 가드(requirePasswordChange 등)가 읽는 쿠키를 변수로 준다. 로그인 라우트는 Cookie 헤더를 직접 읽는다.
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
let readyId: string;
let freshId: string;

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
  vi.mocked(verifyPassword).mockClear();
  vi.mocked(record).mockClear();
  // ready: 비밀번호를 정해 둔 교사. fresh: 임시 비밀번호로 막 초대된 교사(교체 필요). plain: 또 다른 일반 교사.
  readyId = (await makeTeacher({ email: EMAILS.ready, passwordHash, role: "owner" })).id;
  freshId = (
    await makeTeacher({
      email: EMAILS.fresh,
      passwordHash: tempHash,
      role: "teacher",
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() + 7 * DAY),
    })
  ).id;
  await makeTeacher({ email: EMAILS.plain, passwordHash, role: "owner" });
});
afterEach(() => vi.useRealTimers());

type Handler = (req: Request, ctx?: never) => Promise<Response>;
async function call(handler: Handler, path: string, opts: RequestOptions = {}) {
  cookie.token = opts.session;
  return handler(jsonRequest(path, { ip: IP, ...opts }));
}
const login = (email: string, password: string, opts: RequestOptions = {}) =>
  call(loginRoute, "/api/auth/teacher", { body: { email, password }, ...opts });
const change = (session: string | undefined, newPassword: string, opts: RequestOptions = {}) =>
  call(passwordRoute, "/api/auth/teacher/password", { body: { newPassword }, session, ...opts });
const me = (session: string | undefined) => {
  cookie.token = session;
  return adminMe();
};

const emailRow = (email: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:email", email) } });
const timeTravel = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + ms));
};

describe("로그인 (POST /api/auth/teacher)", () => {
  it("이메일·비밀번호가 맞으면 곧바로 정식 교사 세션(8시간)이고 next는 admin이다", async () => {
    const res = await login(EMAILS.ready, PASSWORD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "admin" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const line = setCookie(res, "__Host-classroom_session")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=28800", "Path=/"]));
    const token = sessionOf(res)!;
    expect(await findActiveSession(token)).toMatchObject({ teacherId: readyId, studentId: null });
    expect((await me(token)).status).toBe(200);
    expect((await me(undefined)).status).toBe(401);
    expect(await db.auditLog.count({ where: { action: "teacher.login", actorId: readyId } })).toBe(1);
  });

  it("로그인에 두 번째 단계는 없다: 본문의 code는 쓰이지 않고, auth/teacher 아래에는 password 폴더뿐이다 (ADR 0021)", async () => {
    const res = await call(loginRoute, "/api/auth/teacher", { body: { email: EMAILS.ready, password: PASSWORD, code: "000000" } });
    expect(res.status).toBe(200);
    const teacherApi = join(import.meta.dirname, "..", "..", "src", "app", "api", "auth", "teacher");
    expect(readdirSync(teacherApi).sort()).toEqual(["password", "route.ts"]);
  });

  it("임시 비밀번호 교사는 next가 password이고, 그 세션으로는 교사 API(admin/me)가 403이다", async () => {
    const res = await login(EMAILS.fresh, TEMP);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "password" });
    const pending = sessionOf(res)!;
    expect(await findActiveSession(pending)).toMatchObject({ teacherId: freshId });
    expect((await me(pending)).status).toBe(403);
    expect((await me(undefined)).status).toBe(401);
  });

  it("교체 전 로그인(next: password)만 10분 세션이다: 쿠키 Max-Age와 expiresAt이 같고, 10분이 지나면 교체는 401이다", async () => {
    const res = await login(EMAILS.fresh, TEMP);
    const pending = sessionOf(res)!;
    expect(setCookie(res, "__Host-classroom_session")!.split("; ")).toContain("Max-Age=600");
    const row = await db.session.findFirstOrThrow({ where: { teacherId: freshId } });
    expect(row.expiresAt.getTime() - row.lastSeenAt.getTime()).toBe(10 * 60_000);
    // 이미 비밀번호를 정한 교사의 로그인은 그대로 8시간이다
    expect(setCookie(await login(EMAILS.ready, PASSWORD), "__Host-classroom_session")!.split("; ")).toContain("Max-Age=28800");
    timeTravel(11 * 60_000);
    const late = await change(pending, NEW_PASSWORD);
    expect(late.status).toBe(401);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true, passwordHash: tempHash });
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
    const old = sessionOf(await login(EMAILS.ready, PASSWORD))!;
    const res = await login(EMAILS.ready, PASSWORD, { session: old });
    expect(res.status).toBe(200);
    expect(await findActiveSession(old)).toBeNull();
    expect(await findActiveSession(sessionOf(res)!)).not.toBeNull();
  });

  // 검사 순서와 경계값은 tests/unit/auth-request.test.ts가 고정한다. 여기서는 이 라우트가 공통 전처리를 거치는지(스모크)와 본문 필드 검사만 본다.
  it("스모크: cross-site 403 · JSON이 아니면 415 · 4KB 초과 413, 모두 실패로 세지 않는다", async () => {
    expect((await login(EMAILS.ready, PASSWORD, { secFetchSite: "cross-site" })).status).toBe(403);
    expect((await login(EMAILS.ready, PASSWORD, { contentType: "text/plain" })).status).toBe(415);
    expect((await call(loginRoute, "/api/auth/teacher", { raw: JSON.stringify({ email: EMAILS.ready, password: "x".repeat(5000) }) })).status).toBe(413);
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });

  it("본문 필드가 틀리면 400이고 실패로 세지 않는다", async () => {
    for (const raw of ["not json", "[]", "null", "{}", JSON.stringify({ email: EMAILS.ready }), JSON.stringify({ email: 1, password: "x" }), JSON.stringify({ email: "", password: "x" }), JSON.stringify({ email: EMAILS.ready, password: "" })]) {
      expect((await call(loginRoute, "/api/auth/teacher", { raw })).status, raw).toBe(400);
    }
    expect(await emailRow(EMAILS.ready)).toBeNull();
  });
});

describe("잠금 (이메일 5회/15분)", () => {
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

  it("로그인에 성공하면 그 이메일의 실패 기록을 지운다", async () => {
    await login(EMAILS.ready, "wrong-password-here");
    expect((await emailRow(EMAILS.ready))?.failCount).toBe(1);
    expect((await login(EMAILS.ready, PASSWORD)).status).toBe(200);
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

describe("비밀번호 교체 (POST /api/auth/teacher/password)", () => {
  const pendingSession = async () => sessionOf(await login(EMAILS.fresh, TEMP))!;

  it("임시 비밀번호 → 교체 → 정식 세션 → 새 비밀번호로 재로그인", async () => {
    const pending = await pendingSession();
    const before = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    await new Promise((resolve) => setTimeout(resolve, 20)); // 비밀번호 변경 시각이 달라졌는지 보려고

    const res = await change(pending, NEW_PASSWORD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const line = setCookie(res, "__Host-classroom_session")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["Max-Age=28800", "HttpOnly", "Secure", "SameSite=Lax"]));
    const full = sessionOf(res)!;
    expect(full).not.toBe(pending);
    expect((await me(full)).status).toBe(200);
    // 교체 전에 쓰던 세션은 폐기됐다(세션 고정 방지)
    expect(await findActiveSession(pending)).toBeNull();
    expect((await me(pending)).status).toBe(401);

    // 한 트랜잭션으로 모두 확정됐다
    const done = await db.teacher.findUniqueOrThrow({ where: { id: freshId } });
    expect(done).toMatchObject({ mustChangePassword: false, tempPasswordExpiresAt: null });
    expect(done.passwordChangedAt.getTime()).toBeGreaterThan(before.passwordChangedAt.getTime());
    expect(await verifyPasswordReal(done.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(await verifyPasswordReal(done.passwordHash, TEMP)).toBe(false);
    expect(await db.auditLog.findMany({ where: { actorId: freshId }, select: { action: true }, orderBy: { action: "asc" } })).toEqual([
      { action: "teacher.login" },
      { action: "teacher.password_change" },
    ]);

    // 임시 비밀번호는 더 이상 통과하지 않고, 새 비밀번호는 곧바로 정식 세션이다
    expect((await login(EMAILS.fresh, TEMP)).status).toBe(401);
    await db.loginAttempt.deleteMany({ where: { key: limitKey("teacher:email", EMAILS.fresh) } });
    const again = await login(EMAILS.fresh, NEW_PASSWORD);
    expect(await again.json()).toEqual({ next: "admin" });
    expect((await me(sessionOf(again)!)).status).toBe(200);
  });

  it("비밀번호 정책 위반은 400 invalid_password이고 아무것도 바꾸지 않는다", async () => {
    const pending = await pendingSession();
    const short = await change(pending, "short-pass1"); // 11자
    expect(short.status).toBe(400);
    expect(await errorCode(short)).toBe("invalid_password");
    const same = await change(pending, TEMP); // 임시 비밀번호 그대로
    expect(same.status).toBe(400);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true, passwordHash: tempHash });
    expect(await findActiveSession(pending)).not.toBeNull();
    expect((await change(pending, NEW_PASSWORD)).status).toBe(200); // 바로 다시 시도할 수 있다
  });

  it("이미 비밀번호를 바꾼 교사는 403이다 (이 라우트로 비밀번호를 바꿀 수 없다)", async () => {
    const ready = sessionOf(await login(EMAILS.ready, PASSWORD))!;
    const res = await change(ready, NEW_PASSWORD);
    expect(res.status).toBe(403);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: readyId } })).toMatchObject({ passwordHash });
    // 교체를 마친 직후의 새 세션도 마찬가지다(두 번째 교체 불가)
    const first = await change(await pendingSession(), NEW_PASSWORD);
    expect((await change(sessionOf(first)!, "Yet-another-password-88")).status).toBe(403);
  });

  it("무세션 401, 학생 세션 403", async () => {
    expect((await change(undefined, NEW_PASSWORD)).status).toBe(401);
    const course = await makeCourse({ teacher: { id: readyId } });
    const student = await makeStudent({ course });
    const { token } = await createSession({ studentId: student.id });
    expect((await change(token, NEW_PASSWORD)).status).toBe(403);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true });
  });

  it("교체하면 그 교사의 다른 세션은 모두 폐기된다", async () => {
    const other = (await createSession({ teacherId: freshId })).token;
    const pending = await pendingSession();
    expect((await change(pending, NEW_PASSWORD)).status).toBe(200);
    expect(await findActiveSession(other)).toBeNull();
  });

  it("reset으로 교체 전 상태가 된 교사의 이미 발급된 세션도 교사 API는 즉시 403이다", async () => {
    const live = sessionOf(await login(EMAILS.ready, PASSWORD))!;
    expect((await me(live)).status).toBe(200);
    await db.teacher.update({ where: { id: readyId }, data: { mustChangePassword: true } });
    expect((await me(live)).status).toBe(403);
  });

  it("비활성 교사의 세션은 403이다", async () => {
    const pending = await pendingSession();
    await db.teacher.update({ where: { id: freshId }, data: { disabledAt: new Date() } });
    expect((await change(pending, NEW_PASSWORD)).status).toBe(403);
  });

  it("본문 오류: 415 · 413 · 400 · 다른 사이트 403", async () => {
    const pending = await pendingSession();
    expect((await change(pending, NEW_PASSWORD, { contentType: "text/plain" })).status).toBe(415);
    expect((await call(passwordRoute, "/api/auth/teacher/password", { session: pending, raw: JSON.stringify({ newPassword: "x".repeat(5000) }) })).status).toBe(413);
    expect((await call(passwordRoute, "/api/auth/teacher/password", { session: pending, raw: "{}" })).status).toBe(400);
    expect((await call(passwordRoute, "/api/auth/teacher/password", { session: pending, body: { newPassword: NEW_PASSWORD, trustDevice: "yes" } })).status).toBe(400);
    expect((await change(pending, NEW_PASSWORD, { origin: "https://evil.test" })).status).toBe(403);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: freshId } })).toMatchObject({ mustChangePassword: true });
  });

  it("DB·audit·limit 행에 새 비밀번호·임시 비밀번호 평문이 없다", async () => {
    const pending = await pendingSession();
    await change(pending, NEW_PASSWORD);
    const dump = JSON.stringify({
      teachers: await db.teacher.findMany(),
      audit: await db.auditLog.findMany(),
      attempts: await db.loginAttempt.findMany(),
      sessions: await db.session.findMany(),
    });
    for (const needle of [NEW_PASSWORD, TEMP]) expect(dump).not.toContain(needle);
  });
});

// 모킹된 verifyPassword와 무관하게 실제 검증을 한다
async function verifyPasswordReal(hash: string, password: string) {
  const actual = await vi.importActual<typeof import("@/modules/auth/password")>("@/modules/auth/password");
  return actual.verifyPassword(hash, password);
}
