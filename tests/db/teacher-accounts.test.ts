import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { POST as disableRoute } from "@/app/api/admin/teachers/[id]/disable/route";
import { POST as resetRoute } from "@/app/api/admin/teachers/[id]/reset/route";
import { GET as listRoute, POST as inviteRoute } from "@/app/api/admin/teachers/route";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as setupFinish } from "@/app/api/auth/teacher/setup/finish/route";
import { POST as setupStart } from "@/app/api/auth/teacher/setup/start/route";
import { POST as totpRoute } from "@/app/api/auth/teacher/totp/route";
import { db } from "@/lib/db";
import { TEMP_PASSWORD_ALPHABET, hashPassword, verifyPassword } from "@/modules/auth/password";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { limitKey } from "@/modules/auth/rate-limit";
import { TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import { codeFor, createTeacher, errorCode, jsonRequest, newSecret, secretFromUri, sessionOf, type RequestOptions } from "./teacher-fixtures";

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const PASSWORD = "Correct-Horse-Battery-9";
const NEW_PASSWORD = "A-brand-new-password-77";
const EMAILS = { owner: "ta-owner@example.test", teacher: "ta-teacher@example.test", other: "ta-other@example.test", invited: "ta-invited@example.test" };
const DAY = 24 * 3600_000;

let passwordHash: string;
let owner: { id: string; secret: string };
let teacher: { id: string; secret: string };
let other: { id: string };

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  vi.stubEnv("TOTP_ENC_KEY", TEST_TOTP_ENC_KEY);
  passwordHash = await hashPassword(PASSWORD);
});
afterAll(async () => {
  await clean();
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await clean();
  cookie.token = undefined;
  const ownerSecret = newSecret();
  const teacherSecret = newSecret();
  owner = { id: (await createTeacher({ email: EMAILS.owner, passwordHash, role: "owner", totpSecret: ownerSecret })).id, secret: ownerSecret };
  teacher = { id: (await createTeacher({ email: EMAILS.teacher, passwordHash, role: "teacher", totpSecret: teacherSecret })).id, secret: teacherSecret };
  other = { id: (await createTeacher({ email: EMAILS.other, passwordHash, role: "teacher", totpSecret: newSecret() })).id };
});
afterEach(() => vi.useRealTimers());

async function clean() {
  await db.loginAttempt.deleteMany({});
  await db.auditLog.deleteMany({ where: { action: { startsWith: "teacher." } } });
  await db.teacher.deleteMany({ where: { email: { in: Object.values(EMAILS) } } });
}

const sessionFor = async (teacherId: string, mfaPending = false) => (await createSession({ teacherId, mfaPending })).token;
type Ctx = { params: Promise<{ id: string }> };
const withCtx = (id: string): Ctx => ({ params: Promise.resolve({ id }) });

function invite(session: string | undefined, body: unknown, opts: RequestOptions = {}) {
  cookie.token = session;
  return inviteRoute(jsonRequest("/api/admin/teachers", { body, session, ...opts }));
}
function list(session: string | undefined) {
  cookie.token = session;
  return listRoute();
}
function reset(session: string | undefined, id: string) {
  cookie.token = session;
  return resetRoute(jsonRequest(`/api/admin/teachers/${id}/reset`, { session }), withCtx(id));
}
function disable(session: string | undefined, id: string) {
  cookie.token = session;
  return disableRoute(jsonRequest(`/api/admin/teachers/${id}/disable`, { session }), withCtx(id));
}
const me = (session: string | undefined) => {
  cookie.token = session;
  return adminMe();
};
async function authPost(handler: (req: Request) => Promise<Response>, path: string, body: unknown, session?: string) {
  cookie.token = session;
  return handler(jsonRequest(path, { body, session, ip: "203.0.113.20" }));
}
const login = (email: string, password: string) => authPost(loginRoute, "/api/auth/teacher", { email, password });

type Issued = { teacher: Record<string, unknown> & { id: string }; tempPassword: string; expiresAt: string };

describe("교사 초대 (POST /api/admin/teachers)", () => {
  it("201 + 임시 비밀번호 16자(혼동 문자 제외, 7일 뒤 만료), 교사는 role teacher·must_change_password", async () => {
    const before = Date.now();
    const res = await invite(await sessionFor(owner.id), { email: EMAILS.invited });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Issued;

    expect(body.tempPassword).toHaveLength(16);
    for (const c of body.tempPassword) expect(TEMP_PASSWORD_ALPHABET).toContain(c);
    expect(Math.abs(new Date(body.expiresAt).getTime() - (before + 7 * DAY))).toBeLessThan(60_000);
    expect(body.teacher).toMatchObject({ email: EMAILS.invited, role: "teacher", mustChangePassword: true, totpEnabledAt: null, disabledAt: null });
    expect(Object.keys(body.teacher).sort()).toEqual(
      ["disabledAt", "email", "id", "mustChangePassword", "role", "tempPasswordExpiresAt", "totpEnabledAt"].sort(),
    );

    const row = await db.teacher.findUniqueOrThrow({ where: { id: body.teacher.id } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(row.passwordHash, body.tempPassword)).toBe(true);
    expect(row).toMatchObject({ role: "teacher", mustChangePassword: true, totpSecretEnc: null });
    expect(row.tempPasswordExpiresAt!.getTime()).toBe(new Date(body.expiresAt).getTime());
  });

  it("임시 비밀번호 평문은 DB·audit 어디에도 없고, audit에는 초대 사실만 남는다", async () => {
    const body = (await (await invite(await sessionFor(owner.id), { email: EMAILS.invited })).json()) as Issued;
    const dump = JSON.stringify({ teachers: await db.teacher.findMany(), audit: await db.auditLog.findMany(), attempts: await db.loginAttempt.findMany() });
    expect(dump).not.toContain(body.tempPassword);
    const rows = await db.auditLog.findMany({ where: { action: "teacher.invite" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "teacher", actorId: owner.id, target: body.teacher.id, courseId: null });
  });

  it("같은 이메일(대소문자·공백 무시)은 409이고 행이 늘지 않는다", async () => {
    const session = await sessionFor(owner.id);
    expect((await invite(session, { email: EMAILS.invited })).status).toBe(201);
    for (const email of [EMAILS.invited, EMAILS.invited.toUpperCase(), `  ${EMAILS.invited} `, EMAILS.owner]) {
      expect((await invite(session, { email })).status, email).toBe(409);
    }
    expect(await db.teacher.count({ where: { email: { in: [EMAILS.invited, EMAILS.owner] } } })).toBe(2);
    expect(await db.auditLog.count({ where: { action: "teacher.invite" } })).toBe(1);
  });

  it("요청 오류: 형식이 틀린 이메일 400, 비 JSON 415, CSRF 403", async () => {
    const session = await sessionFor(owner.id);
    for (const email of ["", "nope", "a@b", "a b@c.d", "x".repeat(250) + "@a.kr", 5]) {
      expect((await invite(session, { email })).status, String(email)).toBe(400);
    }
    expect((await invite(session, undefined, { raw: "not json" })).status).toBe(400);
    expect((await invite(session, { email: EMAILS.invited }, { contentType: "text/plain" })).status).toBe(415);
    expect((await invite(session, { email: EMAILS.invited }, { origin: "https://evil.test" })).status).toBe(403);
    expect(await db.teacher.count({ where: { email: EMAILS.invited } })).toBe(0);
  });

  it("초대 → 첫 로그인 → setup → 정식 세션 → 새 비밀번호로 재로그인", async () => {
    const issued = (await (await invite(await sessionFor(owner.id), { email: EMAILS.invited })).json()) as Issued;

    const first = await login(EMAILS.invited, issued.tempPassword);
    expect(await first.json()).toEqual({ next: "setup" });
    const pending = sessionOf(first)!;
    expect((await me(pending)).status).toBe(403); // 정식 세션 전에는 admin 불가

    const uri = ((await (await authPost(setupStart, "/api/auth/teacher/setup/start", {}, pending)).json()) as { otpauthUri: string }).otpauthUri;
    const secret = secretFromUri(uri);
    const done = await authPost(setupFinish, "/api/auth/teacher/setup/finish", { newPassword: NEW_PASSWORD, code: codeFor(secret) }, pending);
    expect(done.status).toBe(200);
    const full = sessionOf(done)!;
    const meRes = await me(full);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ teacher: { email: EMAILS.invited, role: "teacher" } });

    // teacher 역할은 계정 관리에 접근할 수 없다
    expect((await list(full)).status).toBe(403);

    // 이후 로그인은 새 비밀번호 + TOTP
    expect((await login(EMAILS.invited, issued.tempPassword)).status).toBe(401);
    const again = await login(EMAILS.invited, NEW_PASSWORD);
    expect(await again.json()).toEqual({ next: "totp" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 30_000); // 설정에 쓴 step의 코드는 소비됐다
    expect((await authPost(totpRoute, "/api/auth/teacher/totp", { code: codeFor(secret) }, sessionOf(again)!)).status).toBe(200);
  });
});

describe("교사 목록 (GET /api/admin/teachers)", () => {
  it("교사들의 요약만 돌려주고 해시·TOTP 비밀 열은 없다", async () => {
    const res = await list(await sessionFor(owner.id));
    expect(res.status).toBe(200);
    const { teachers } = (await res.json()) as { teachers: Record<string, unknown>[] };
    const mine = teachers.filter((t) => Object.values(EMAILS).includes(t.email as string));
    expect(mine.map((t) => t.email)).toEqual([EMAILS.other, EMAILS.owner, EMAILS.teacher]);
    for (const t of mine) {
      expect(Object.keys(t).sort()).toEqual(["disabledAt", "email", "id", "mustChangePassword", "role", "tempPasswordExpiresAt", "totpEnabledAt"]);
      expect(t.totpEnabledAt).not.toBeNull();
    }
    const text = JSON.stringify(teachers);
    expect(text).not.toContain("argon2");
    expect(text).not.toMatch(/passwordHash|totpSecretEnc|totpPendingSecretEnc/);
  });
});

describe("owner 전용 접근 제어", () => {
  it("teacher 역할은 네 라우트 모두 403", async () => {
    const session = await sessionFor(teacher.id);
    expect((await list(session)).status).toBe(403);
    expect((await invite(session, { email: EMAILS.invited })).status).toBe(403);
    expect((await reset(session, other.id)).status).toBe(403);
    expect((await disable(session, other.id)).status).toBe(403);
    expect(await db.teacher.count({ where: { email: EMAILS.invited } })).toBe(0);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: other.id } })).disabledAt).toBeNull();
  });

  it("무세션 401, mfa_pending(owner여도) 403", async () => {
    expect((await list(undefined)).status).toBe(401);
    expect((await invite(undefined, { email: EMAILS.invited })).status).toBe(401);
    expect((await reset(undefined, other.id)).status).toBe(401);
    expect((await disable(undefined, other.id)).status).toBe(401);
    const pending = await sessionFor(owner.id, true);
    expect((await list(pending)).status).toBe(403);
    expect((await invite(pending, { email: EMAILS.invited })).status).toBe(403);
    expect((await reset(pending, other.id)).status).toBe(403);
    expect((await disable(pending, other.id)).status).toBe(403);
  });

  it("학생 세션은 403", async () => {
    const year = await db.schoolYear.create({ data: { year: 2091, startsOn: new Date("2091-03-02"), endsOn: new Date("2092-02-28") } });
    const course = await db.course.create({ data: { schoolYearId: year.id, teacherId: owner.id, subject: "수학", grade: 1, classNo: 1 } });
    const student = await db.student.create({ data: { courseId: course.id, number: 1, codeHash: "ta-student-hash", codeIssuedAt: new Date() } });
    try {
      const { token } = await createSession({ studentId: student.id });
      expect((await list(token)).status).toBe(403);
      expect((await invite(token, { email: EMAILS.invited })).status).toBe(403);
    } finally {
      await db.session.deleteMany({ where: { studentId: student.id } });
      await db.student.delete({ where: { id: student.id } });
      await db.course.delete({ where: { id: course.id } });
      await db.schoolYear.delete({ where: { id: year.id } });
    }
  });

  it("비활성화된 owner의 살아 있는 세션도 403이다 (방어 심층화)", async () => {
    const session = await sessionFor(owner.id);
    expect((await list(session)).status).toBe(200);
    await db.teacher.update({ where: { id: owner.id }, data: { disabledAt: new Date() } });
    expect((await list(session)).status).toBe(403);
    expect((await me(session)).status).toBe(403);
  });
});

describe("임시 비밀번호 재발급 (POST :id/reset)", () => {
  it("새 임시 비밀번호가 나가고, 구 비밀번호·TOTP·세션이 모두 못 쓰게 되며 다시 첫 로그인 절차를 거친다", async () => {
    const victim = await sessionFor(teacher.id);
    expect((await me(victim)).status).toBe(200);
    const extraPending = await sessionFor(teacher.id, true);

    const res = await reset(await sessionFor(owner.id), teacher.id);
    expect(res.status).toBe(200);
    const issued = (await res.json()) as Issued;
    expect(issued.tempPassword).toHaveLength(16);
    expect(issued.teacher).toMatchObject({ id: teacher.id, mustChangePassword: true, totpEnabledAt: null });

    // 기존 세션은 즉시 무효
    expect((await me(victim)).status).toBe(401);
    expect(await findActiveSession(extraPending)).toBeNull();
    // DB 상태
    const row = await db.teacher.findUniqueOrThrow({ where: { id: teacher.id } });
    expect(row).toMatchObject({ mustChangePassword: true, totpSecretEnc: null, totpEnabledAt: null, totpPendingSecretEnc: null });
    expect(row.tempPasswordExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * DAY);

    // 구 비밀번호는 401, 새 임시 비밀번호는 setup으로 들어가며 구 TOTP로는 정식 세션을 못 받는다
    expect((await login(EMAILS.teacher, PASSWORD)).status).toBe(401);
    const first = await login(EMAILS.teacher, issued.tempPassword);
    expect(await first.json()).toEqual({ next: "setup" });
    const old = await authPost(totpRoute, "/api/auth/teacher/totp", { code: codeFor(teacher.secret) }, sessionOf(first)!);
    expect(old.status).toBe(403);
    expect(await errorCode(old)).toBe("setup_required");

    // 평문은 어디에도 없다
    const dump = JSON.stringify({ teachers: await db.teacher.findMany(), audit: await db.auditLog.findMany() });
    expect(dump).not.toContain(issued.tempPassword);
    expect(await db.auditLog.count({ where: { action: "teacher.reset", actorId: owner.id, target: teacher.id } })).toBe(1);
  });

  it("잠겨 있던 교사의 로그인 잠금도 풀어 준다", async () => {
    for (let i = 0; i < 5; i++) await login(EMAILS.teacher, "wrong-password-here");
    expect((await login(EMAILS.teacher, PASSWORD)).status).toBe(429);
    const issued = (await (await reset(await sessionFor(owner.id), teacher.id)).json()) as Issued;
    expect(await db.loginAttempt.count({ where: { key: limitKey("teacher:email", EMAILS.teacher) } })).toBe(0);
    expect((await login(EMAILS.teacher, issued.tempPassword)).status).toBe(200);
  });

  it("자기 자신은 403이다 (탈취된 owner 세션이 자기 계정을 넘겨받는 경로 차단). 아무것도 바뀌지 않는다", async () => {
    const session = await sessionFor(owner.id);
    const before = await db.teacher.findUniqueOrThrow({ where: { id: owner.id } });
    const res = await reset(session, owner.id);
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toMatch(/tempPassword/);
    expect(await db.teacher.findUniqueOrThrow({ where: { id: owner.id } })).toEqual(before);
    expect((await me(session)).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "teacher.reset" } })).toBe(0);
  });

  it("없는 id·형식이 틀린 id는 404, 비활성 교사는 409", async () => {
    const session = await sessionFor(owner.id);
    expect((await reset(session, crypto.randomUUID())).status).toBe(404);
    expect((await reset(session, "not-a-uuid")).status).toBe(404);
    await db.teacher.update({ where: { id: other.id }, data: { disabledAt: new Date() } });
    expect((await reset(session, other.id)).status).toBe(409);
  });
});

describe("교사 비활성화 (POST :id/disable)", () => {
  it("세션이 즉시 폐기되고 로그인이 막힌다 (일반 실패와 같은 401)", async () => {
    const victim = await sessionFor(teacher.id);
    const victimPending = await sessionFor(teacher.id, true);
    expect((await me(victim)).status).toBe(200);

    const res = await disable(await sessionFor(owner.id), teacher.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ teacher: { id: teacher.id, disabledAt: expect.any(String) } });

    expect((await me(victim)).status).toBe(401);
    expect(await findActiveSession(victimPending)).toBeNull();
    expect(await db.session.count({ where: { teacherId: teacher.id, revokedAt: null } })).toBe(0);

    const blocked = await login(EMAILS.teacher, PASSWORD);
    const unknown = await login("ta-nobody@example.test", PASSWORD);
    expect([blocked.status, await blocked.text()]).toEqual([unknown.status, await unknown.text()]);
    expect(await db.auditLog.count({ where: { action: "teacher.disable", actorId: owner.id, target: teacher.id } })).toBe(1);
  });

  it("자기 자신은 403이고 아무것도 바뀌지 않는다", async () => {
    const session = await sessionFor(owner.id);
    expect((await disable(session, owner.id)).status).toBe(403);
    expect((await db.teacher.findUniqueOrThrow({ where: { id: owner.id } })).disabledAt).toBeNull();
    expect((await me(session)).status).toBe(200);
  });

  it("이미 비활성이면 그대로 200이고 audit은 한 번만 남는다", async () => {
    const session = await sessionFor(owner.id);
    const first = (await (await disable(session, other.id)).json()) as { teacher: { disabledAt: string } };
    const second = (await (await disable(session, other.id)).json()) as { teacher: { disabledAt: string } };
    expect(second.teacher.disabledAt).toBe(first.teacher.disabledAt);
    expect(await db.auditLog.count({ where: { action: "teacher.disable", target: other.id } })).toBe(1);
  });

  it("없는 id·형식이 틀린 id는 404", async () => {
    const session = await sessionFor(owner.id);
    expect((await disable(session, crypto.randomUUID())).status).toBe(404);
    expect((await disable(session, "not-a-uuid")).status).toBe(404);
  });
});
