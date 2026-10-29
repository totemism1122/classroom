import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as useRemember } from "@/app/api/auth/remember/route";
import { POST as login } from "@/app/api/auth/student/route";
import { db } from "@/lib/db";
import { hashCode } from "@/modules/auth/code";
import {
  REMEMBER_COOKIE,
  REMEMBER_HARD_MS,
  REMEMBER_IDLE_MS,
  REMEMBER_ROTATION_GRACE_MS,
  issueRemember,
  revokeAllRememberForStudent,
  revokeRememberByCookie,
} from "@/modules/auth/remember";
import { SESSION_COOKIE, findActiveSession, revokeSession } from "@/modules/auth/session";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { createWorld, destroyWorld, type World } from "./auth-fixtures";

// 트랜잭션 안 호출 순서(잠금 순서)를 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/session")>();
  return { ...actual, revokeSession: vi.fn(actual.revokeSession) };
});
vi.mock("@/modules/auth/remember", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/remember")>();
  return { ...actual, issueRemember: vi.fn(actual.issueRemember), revokeRememberByCookie: vi.fn(actual.revokeRememberByCookie) };
});

// 이슈 #5 / ADR 0006·0013. 라우트 핸들러를 직접 불러 쿠키·Set-Cookie까지 확인한다.

const CODE_A1 = "ABCD2345";
const CODE_A2 = "WXYZ6789";
const SITE = "https://school.test";
const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const CHROMEBOOK_UA = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const T0 = new Date("2094-04-01T09:00:00+09:00");
const DAY = 24 * 3600_000;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

let w: World;
beforeAll(async () => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  w = await createWorld("rem");
  await db.student.update({ where: { id: w.studentA1.id }, data: { codeHash: await hashCode(CODE_A1) } });
  await db.student.update({ where: { id: w.studentA2.id }, data: { codeHash: await hashCode(CODE_A2) } });
});
afterAll(async () => {
  await clean();
  await destroyWorld(w);
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await clean();
  await setRemember(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

const studentIds = () => [w.studentA1.id, w.studentA2.id, w.studentB1.id, w.inactiveA.id];

async function clean() {
  await db.loginAttempt.deleteMany({});
  await db.rememberToken.deleteMany({ where: { studentId: { in: studentIds() } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "student." } } });
  await db.notification.deleteMany({ where: { teacherId: { in: [w.teacherA.id, w.teacherB.id] } } });
  await db.session.deleteMany({ where: { studentId: { in: studentIds() } } });
  await db.student.update({ where: { id: w.studentA1.id }, data: { status: "active" } });
}

const setRemember = (enabled: boolean) => db.course.update({ where: { id: w.courseA.id }, data: { rememberEnabled: enabled } });
const at = (ms: number) => vi.setSystemTime(new Date(T0.getTime() + ms));

type ReqOpts = {
  ua?: string;
  session?: string;
  remember?: string;
  origin?: string | null;
  secFetchSite?: string;
  contentType?: string | null;
  body?: string;
};

function headersFor(opts: ReqOpts): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": opts.ua ?? IPAD_UA };
  if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
  if (opts.secFetchSite) headers["sec-fetch-site"] = opts.secFetchSite;
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  const cookies = [opts.session && `${SESSION_COOKIE}=${opts.session}`, opts.remember && `${REMEMBER_COOKIE}=${opts.remember}`].filter(Boolean);
  if (cookies.length) headers.cookie = cookies.join("; ");
  return headers;
}

function loginWith(code: string, remember: unknown, opts: ReqOpts = {}) {
  const body = JSON.stringify(remember === undefined ? { code } : { code, remember });
  return login(new Request(`${SITE}/api/auth/student`, { method: "POST", headers: headersFor(opts), body }));
}

function use(cookie: string | undefined, opts: ReqOpts = {}) {
  return useRemember(
    new Request(`${SITE}/api/auth/remember`, {
      method: "POST",
      headers: headersFor({ ...opts, remember: cookie }),
      body: opts.body ?? "{}",
    }),
  );
}

function doLogout(opts: ReqOpts = {}) {
  return logout(new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: headersFor({ ...opts, contentType: null }) }));
}

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const valueOf = (line: string | undefined) => line?.split(";")[0].split("=").slice(1).join("=");
const sessionOf = (res: Response) => valueOf(setCookie(res, SESSION_COOKIE));
const rememberOf = (res: Response) => valueOf(setCookie(res, REMEMBER_COOKIE));
const split = (cookie: string) => {
  const [selector, validator] = cookie.split(".");
  return { selector, validator };
};
const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

/** 로그인을 거치지 않고 토큰만 발급한다 (현재 가짜 시계 시각 기준) */
async function issue(studentId: string, ua = "iPad Safari"): Promise<string> {
  const cookie = await db.$transaction((tx) => issueRemember(tx, { studentId, deviceLabel: ua, at: new Date() }));
  if (!cookie) throw new Error("발급되지 않음");
  return cookie.value;
}

const tokens = (studentId: string) => db.rememberToken.findMany({ where: { studentId }, orderBy: { hardExpiresAt: "asc" } });
const active = (studentId: string) => db.rememberToken.count({ where: { studentId, revokedAt: null } });

// 토큰 변경(폐기·회전)을 커밋하지 않은 채 붙잡아 두고 사용 요청을 겹친다. 사용 요청은 변경 전 상태를 읽은 뒤 잠금에서 기다린다.
async function withUncommittedChange(
  studentId: string,
  data: Parameters<typeof db.rememberToken.updateMany>[0]["data"],
  during: () => Promise<Response>,
): Promise<Response> {
  let locked!: () => void;
  let release!: () => void;
  const lockedPromise = new Promise<void>((resolve) => (locked = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const blocker = db.$transaction(
    async (tx) => {
      await tx.rememberToken.updateMany({ where: { studentId, revokedAt: null }, data });
      locked();
      await gate;
    },
    { timeout: 30_000 },
  );
  await lockedPromise;
  const pending = during();
  await new Promise((resolve) => setTimeout(resolve, 400)); // 사용 요청이 읽기를 마치고 잠금에서 기다리게 한다
  release();
  await blocker;
  return pending;
}

describe("발급 (POST /api/auth/student)", () => {
  it("remember: true면 응답 remember:true + 쿠키(HttpOnly·Secure·SameSite=Lax·Path=/·30일), DB에는 selector와 해시만", async () => {
    const res = await loginWith(CODE_A1, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: true });

    const line = setCookie(res, REMEMBER_COOKIE)!;
    expect(line.split("; ")).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^${REMEMBER_COOKIE}=[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}$`)),
        "HttpOnly",
        "Secure",
        "SameSite=Lax",
        "Path=/",
        `Max-Age=${REMEMBER_IDLE_MS / 1000}`,
      ]),
    );
    expect(line).not.toMatch(/Domain=/i);

    const { selector, validator } = split(valueOf(line)!);
    const [row] = await tokens(w.studentA1.id);
    expect(row).toMatchObject({ selector, validatorHash: sha256(validator), prevValidatorHash: null, deviceLabel: "iPad Safari", lastUsedAt: null, revokedAt: null });
    expect(row.expiresAt).toEqual(new Date(T0.getTime() + REMEMBER_IDLE_MS));
    expect(row.hardExpiresAt).toEqual(new Date(T0.getTime() + REMEMBER_HARD_MS));
  });

  it("remember를 요청하지 않으면(없음·false) 발급하지 않고 remember:false", async () => {
    for (const remember of [undefined, false]) {
      const res = await loginWith(CODE_A1, remember);
      expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: false });
      expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    }
    expect(await tokens(w.studentA1.id)).toHaveLength(0);
  });

  it("boolean이 아닌 remember는 400이고 세션도 만들지 않는다", async () => {
    for (const remember of ["true", 1, null, {}]) {
      const res = await loginWith(CODE_A1, remember);
      expect(res.status, JSON.stringify(remember)).toBe(400);
    }
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
  });

  it("강좌가 OFF면 로그인만 성공하고 remember:false, 쿠키·토큰 없음", async () => {
    await setRemember(false);
    const res = await loginWith(CODE_A1, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: false });
    expect(sessionOf(res)).toBeDefined();
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    expect(await tokens(w.studentA1.id)).toHaveLength(0);
  });

  it("4번째 기기를 등록하면 가장 오래 쓰지 않은 토큰이 폐기된다", async () => {
    const cookies: string[] = [];
    for (let i = 0; i < 4; i++) {
      at(i * 1000);
      const res = await loginWith(CODE_A1, true, { ua: i % 2 ? CHROMEBOOK_UA : IPAD_UA });
      cookies.push(rememberOf(res)!);
    }
    const rows = await db.rememberToken.findMany({ where: { studentId: w.studentA1.id }, orderBy: { hardExpiresAt: "asc" } });
    expect(rows.map((r) => r.revokedAt !== null)).toEqual([true, false, false, false]);
    expect(rows[0].selector).toBe(split(cookies[0]).selector);
    expect(await active(w.studentA1.id)).toBe(3);
    expect((await use(cookies[0])).status).toBe(401); // 폐기된 기기
    expect((await use(cookies[3])).status).toBe(200);
  });

  it("오래 쓰지 않은 기준은 last_used_at이다 (발급이 오래돼도 최근에 썼으면 남긴다)", async () => {
    const a = await issue(w.studentA1.id);
    at(1000);
    const b = await issue(w.studentA1.id);
    at(2000);
    await issue(w.studentA1.id);
    at(3000);
    expect((await use(a)).status).toBe(200); // a를 사용: last_used_at = 3초
    at(4000);
    await issue(w.studentA1.id);
    const byRevoked = Object.fromEntries((await tokens(w.studentA1.id)).map((r) => [r.selector, r.revokedAt !== null]));
    expect(byRevoked[split(b).selector]).toBe(true);
    expect(byRevoked[split(a).selector]).toBe(false);
    expect(await active(w.studentA1.id)).toBe(3);
  });

  it("다른 학생의 토큰은 3기기 한도에 세지 않는다", async () => {
    for (let i = 0; i < 3; i++) await issue(w.studentA2.id);
    await issue(w.studentA1.id);
    expect(await active(w.studentA1.id)).toBe(1);
    expect(await active(w.studentA2.id)).toBe(3);
  });

  it("동시 로그인이 몰려도 유효 토큰은 3개를 넘지 않는다", async () => {
    await Promise.all(Array.from({ length: 6 }, () => issue(w.studentA1.id)));
    expect(await active(w.studentA1.id)).toBe(3);
  });

  it("교사 id로는 토큰을 만들 수 없다 (타입 + FK)", async () => {
    // @ts-expect-error issueRemember는 studentId만 받는다
    const call = () => issueRemember(db, { teacherId: w.teacherA.id, deviceLabel: "x", at: new Date() });
    expect(call).toBeTypeOf("function");
    await expect(
      db.rememberToken.create({
        data: { studentId: w.teacherA.id, selector: "t".repeat(22), validatorHash: "h", expiresAt: new Date(), hardExpiresAt: new Date() },
      }),
    ).rejects.toThrow();
  });
});

describe("사용과 회전 (POST /api/auth/remember)", () => {
  it("쿠키로 새 세션을 받고 validator가 회전한다 (구 validator는 prev로 남는다)", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    at(60_000);
    const res = await use(v0);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const session = setCookie(res, SESSION_COOKIE)!;
    expect(session.split("; ")).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=43200", "Path=/"]));
    expect(await findActiveSession(sessionOf(res)!, new Date())).toMatchObject({ studentId: w.studentA1.id });

    const v1 = rememberOf(res)!;
    expect(split(v1).selector).toBe(split(v0).selector);
    expect(split(v1).validator).not.toBe(split(v0).validator);
    const [row] = await tokens(w.studentA1.id);
    expect(row).toMatchObject({ validatorHash: sha256(split(v1).validator), prevValidatorHash: sha256(split(v0).validator) });
    expect(row.lastUsedAt).toEqual(new Date(T0.getTime() + 60_000));
    expect(row.expiresAt).toEqual(new Date(T0.getTime() + 60_000 + REMEMBER_IDLE_MS));
    expect(setCookie(res, REMEMBER_COOKIE)).toContain(`Max-Age=${REMEMBER_IDLE_MS / 1000}`);
  });

  it("새 validator로만 통과한다: 현재 값이 아니면 직전 값이든 더 오래된 값이든 통과하지 못한다", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    at(60_000);
    const v1 = rememberOf(await use(v0))!;
    at(120_000);
    const v2 = rememberOf(await use(v1))!;
    at(180_000);
    expect((await use(v2)).status).toBe(200); // 현재 값만 통과
  });

  it("성공하면 audit student.remember.login(기기 요약만)이 남는다", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    await use(v0, { ua: CHROMEBOOK_UA });
    const rows = await db.auditLog.findMany({ where: { action: "student.remember.login" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "student", actorId: w.studentA1.id, courseId: w.courseA.id, meta: { ua: "ChromeOS Chrome" } });
  });

  it("요청에 기존 세션이 실려 오면 폐기하고 새 세션을 준다 (세션 고정 방지)", async () => {
    const login1 = await loginWith(CODE_A1, true);
    const oldSession = sessionOf(login1)!;
    const res = await use(rememberOf(login1), { session: oldSession });
    expect(res.status).toBe(200);
    const newSession = sessionOf(res)!;
    expect(newSession).not.toBe(oldSession);
    expect(await findActiveSession(oldSession, new Date())).toBeNull();
    expect(await findActiveSession(newSession, new Date())).not.toBeNull();
    expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(1);
  });

  it("활성 세션이 둘이 되면 로그인과 같은 duplicate_session 알림을 한 번만 남긴다", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    const v1 = rememberOf(await use(v0))!;
    await use(v1);
    const notices = await db.notification.findMany({ where: { kind: "duplicate_session" } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ teacherId: w.teacherA.id, studentId: w.studentA1.id, courseId: w.courseA.id });
  });

  it("쿠키가 없거나 형식이 틀리거나 selector가 없으면 401 + remember 쿠키 삭제", async () => {
    const other = await issue(w.studentA2.id);
    for (const cookie of [undefined, "garbage", "a.b", `${"x".repeat(22)}.${"y".repeat(43)}`, `${split(other).selector}.${"y".repeat(42)}`]) {
      const res = await use(cookie);
      expect(res.status, String(cookie)).toBe(401);
      expect(await errorCode(res)).toBe("invalid_remember");
      expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
      expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
    }
    expect(await active(w.studentA2.id)).toBe(1);
  });

  it("마지막 회전 뒤 30초 안에 아예 틀린 validator가 오면 401만 돌려주고 토큰·세션·알림은 그대로다", async () => {
    const real = await issue(w.studentA1.id);
    const v1 = rememberOf(await use(real))!; // 회전: last_used_at = 지금
    const before = await tokens(w.studentA1.id);
    const sessions = await db.session.count({ where: { studentId: w.studentA1.id } });

    at(10_000);
    const res = await use(`${split(real).selector}.${"A".repeat(43)}`);
    expect(res.status).toBe(401);
    // 쿠키 삭제를 내리지 않는다: 늦게 도착한 응답이 브라우저의 최신 쿠키를 지우면 안 된다.
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    expect(await tokens(w.studentA1.id)).toEqual(before);
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(sessions);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(0);
    expect((await use(v1)).status).toBe(200); // 진짜 기기는 영향 없음
  });

  it("30초가 지난 뒤 아예 틀린 validator가 오면 도난으로 보고 전부 폐기한다 (회전한 적 없는 토큰도 마찬가지)", async () => {
    const real = await issue(w.studentA1.id);
    const rotated = rememberOf(await use(real))!;
    const unused = await issue(w.studentA1.id);
    at(REMEMBER_ROTATION_GRACE_MS + 1000);

    const res = await use(`${split(rotated).selector}.${"A".repeat(43)}`);
    expect(res.status).toBe(401);
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
    expect((await use(unused)).status).toBe(401);

    // 회전한 적 없는 토큰에 틀린 validator: 유예 근거(마지막 회전)가 없으므로 도난이다
    const fresh = await issue(w.studentA1.id);
    expect((await use(`${split(fresh).selector}.${"B".repeat(43)}`)).status).toBe(401);
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(2);
  });

  it("공격자가 훔친 값으로 먼저 두 번 회전해도, 피해자의 옛 값이 오는 순간 드러난다", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!; // 피해자와 공격자가 같은 v0을 가졌다
    at(60_000);
    const v1 = rememberOf(await use(v0))!; // 공격자 회전 1
    at(120_000);
    const v2 = rememberOf(await use(v1))!; // 공격자 회전 2
    const attackerSession = sessionOf(await use(v2))!; // 공격자는 회전 3까지 하고 세션을 쥐고 있다
    at(180_000);

    const res = await use(v0, { ua: CHROMEBOOK_UA }); // 피해자 기기가 옛 값을 낸다: 직전 값도 아닌 더 오래된 값
    expect(res.status).toBe(401);
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await findActiveSession(attackerSession, new Date())).toBeNull();
    expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(0);
    const notices = await db.notification.findMany({ where: { kind: "remember_reuse" } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ teacherId: w.teacherA.id, studentId: w.studentA1.id });
    expect(await db.auditLog.count({ where: { action: "student.remember.reuse" } })).toBe(1);
  });

  it("회전 직후 30초 안이라도 직전 값이 아닌 더 오래된 값은 401만이다 (도난 처리는 30초 뒤)", async () => {
    const v0 = await issue(w.studentA1.id);
    const v1 = rememberOf(await use(v0))!;
    at(5_000);
    rememberOf(await use(v1));
    at(8_000);
    const res = await use(v0); // 마지막 회전은 3초 전, v0은 직전 값(v1)이 아니다
    expect(res.status).toBe(401);
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    expect(await active(w.studentA1.id)).toBe(1);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(0);
    at(5_000 + REMEMBER_ROTATION_GRACE_MS + 1);
    expect((await use(v0)).status).toBe(401);
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
  });

  it("강좌가 OFF가 되면 사용도 거부되고 쿠키가 삭제된다 (의도: 다시 켜도 브라우저 쪽 쿠키는 복구되지 않는다)", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    await setRemember(false);
    const res = await use(v0);
    expect(res.status).toBe(401);
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(1); // 로그인 때 만든 것뿐
    await setRemember(true);
    expect((await use(v0)).status).toBe(200); // 토큰 자체는 폐기하지 않았다(쿠키를 다시 갖고 있다면 통한다)
  });

  it("inactive 학생은 거부된다", async () => {
    const v0 = await issue(w.studentA1.id);
    await db.student.update({ where: { id: w.studentA1.id }, data: { status: "inactive" } });
    const res = await use(v0);
    expect(res.status).toBe(401);
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
  });

  it("폐기된 토큰은 거부된다", async () => {
    const v0 = await issue(w.studentA1.id);
    await revokeAllRememberForStudent(w.studentA1.id);
    expect((await use(v0)).status).toBe(401);
  });
});

describe("회전 경쟁과 30초 유예", () => {
  it("같은 쿠키로 동시에 온 요청 2건: 둘 다 200, 토큰 1개 유지, 폐기·알림 없음, remember Set-Cookie는 1건", async () => {
    for (let round = 0; round < 5; round++) {
      await clean();
      const v0 = await issue(w.studentA1.id);
      const [r1, r2] = await Promise.all([use(v0), use(v0)]);
      expect([r1.status, r2.status]).toEqual([200, 200]);
      const rotated = [r1, r2].map(rememberOf).filter(Boolean);
      expect(rotated, `round ${round}`).toHaveLength(1);
      expect(sessionOf(r1)).not.toBe(sessionOf(r2));

      const rows = await tokens(w.studentA1.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].revokedAt).toBeNull();
      expect(rows[0].validatorHash).toBe(sha256(split(rotated[0]!).validator));
      expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(0);
      expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(2);
      expect((await use(rotated[0])).status).toBe(200); // 브라우저에 남는 새 쿠키가 통한다
    }
  });

  it("회전 직후 30초 이내에 구 validator가 오면(경계 포함) 회전 없이 세션만 발급한다", async () => {
    const v0 = await issue(w.studentA1.id);
    const v1 = rememberOf(await use(v0))!;
    const before = (await tokens(w.studentA1.id))[0];

    at(REMEMBER_ROTATION_GRACE_MS); // 회전은 T0에 했다: 정확히 30초
    const res = await use(v0);
    expect(res.status).toBe(200);
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    expect(await tokens(w.studentA1.id)).toEqual([before]);
    expect((await use(v1)).status).toBe(200);
  });

  it("31초 뒤 구 validator: 401, 그 학생의 remember 토큰·세션 전부 폐기, 알림 1건, audit", async () => {
    const v0 = await issue(w.studentA1.id);
    const otherDevice = await issue(w.studentA1.id, "Android Chrome");
    const otherStudent = await issue(w.studentA2.id);
    const v1 = rememberOf(await use(v0))!;
    const sessionB = sessionOf(await use(otherDevice))!;
    const bystander = sessionOf(await use(otherStudent))!;
    expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(2);

    at(REMEMBER_ROTATION_GRACE_MS + 1000);
    const res = await use(v0, { ua: CHROMEBOOK_UA });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("invalid_remember");
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();

    expect(await active(w.studentA1.id)).toBe(0);
    expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(0);
    expect(await findActiveSession(sessionB, new Date())).toBeNull();
    expect((await use(v1)).status).toBe(401); // 정상 기기의 새 쿠키도 이제 무효

    const notices = await db.notification.findMany({ where: { kind: "remember_reuse" } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ teacherId: w.teacherA.id, studentId: w.studentA1.id, courseId: w.courseA.id, readAt: null });
    const audit = await db.auditLog.findMany({ where: { action: "student.remember.reuse" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "student", actorId: w.studentA1.id, courseId: w.courseA.id, meta: { ua: "ChromeOS Chrome" } });

    // 다른 학생은 영향 없다
    expect(await active(w.studentA2.id)).toBe(1);
    expect(await findActiveSession(bystander, new Date())).not.toBeNull();
  });

  it("도난 처리가 동시에 두 번 들어와도 알림·audit은 한 번만 남는다", async () => {
    const v0 = await issue(w.studentA1.id);
    await use(v0);
    at(REMEMBER_ROTATION_GRACE_MS + 1000);
    const results = await Promise.all([use(v0), use(v0), use(v0)]);
    expect(results.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "student.remember.reuse" } })).toBe(1);
  });
});

describe("만료", () => {
  it("30일 미사용이면 만료된다 (경계: 정확히 30일째부터)", async () => {
    const v0 = await issue(w.studentA1.id);
    at(REMEMBER_IDLE_MS - 1);
    const ok = await use(v0);
    expect(ok.status).toBe(200);
    const v1 = rememberOf(ok)!;

    at(REMEMBER_IDLE_MS - 1 + REMEMBER_IDLE_MS); // 사용 시점에서 다시 30일
    const expired = await use(v1);
    expect(expired.status).toBe(401);
    expect(setCookie(expired, REMEMBER_COOKIE)).toContain("Max-Age=0");
  });

  it("사용을 이어가도 발급 90일째에는 만료되고, expires_at은 hard_expires_at을 넘지 않는다", async () => {
    let cookie = await issue(w.studentA1.id);
    const hard = T0.getTime() + REMEMBER_HARD_MS;
    for (const day of [25, 50, 75]) {
      at(day * DAY);
      const res = await use(cookie);
      expect(res.status, `day ${day}`).toBe(200);
      cookie = rememberOf(res)!;
      const [row] = await tokens(w.studentA1.id);
      expect(row.expiresAt.getTime()).toBeLessThanOrEqual(hard);
      expect(row.hardExpiresAt.getTime()).toBe(hard);
    }
    // 75일째 사용: min(75+30, 90)일 = 90일. 쿠키 Max-Age도 15일로 줄어든다.
    expect((await tokens(w.studentA1.id))[0].expiresAt.getTime()).toBe(hard);
    at(75 * DAY);
    const again = await use(cookie);
    expect(setCookie(again, REMEMBER_COOKIE)).toContain(`Max-Age=${15 * 24 * 3600}`);
    cookie = rememberOf(again)!;

    at(90 * DAY - 1);
    const last = await use(cookie);
    expect(last.status).toBe(200);
    cookie = rememberOf(last)!;

    at(90 * DAY);
    expect((await use(cookie)).status).toBe(401);
  });
});

describe("로그아웃", () => {
  it("그 기기의 토큰만 폐기하고 두 쿠키를 지운다. 다른 기기는 유지된다", async () => {
    const device1 = rememberOf(await loginWith(CODE_A1, true))!;
    const device2 = rememberOf(await loginWith(CODE_A1, true))!;
    const session = sessionOf(await use(device1))!;

    const res = await doLogout({ session, remember: device1 });
    expect(res.status).toBe(204);
    expect(setCookie(res, SESSION_COOKIE)).toContain("Max-Age=0");
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(await findActiveSession(session, new Date())).toBeNull();

    const rows = new Map((await tokens(w.studentA1.id)).map((r) => [r.selector, r.revokedAt !== null]));
    expect(rows.get(split(device1).selector)).toBe(true);
    expect(rows.get(split(device2).selector)).toBe(false);
    expect((await use(device1)).status).toBe(401);
    expect((await use(device2)).status).toBe(200);
  });

  it("세션도 remember도 없으면 쿠키만 지우고 204", async () => {
    const res = await doLogout();
    expect(res.status).toBe(204);
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect((await doLogout({ remember: "garbage" })).status).toBe(204);
  });

  it("validator가 맞지 않는 쿠키로는 남의 토큰을 폐기할 수 없다", async () => {
    const real = await issue(w.studentA1.id);
    const res = await doLogout({ remember: `${split(real).selector}.${"A".repeat(43)}` });
    expect(res.status).toBe(204);
    expect(await active(w.studentA1.id)).toBe(1);
  });

  it("출처가 다른 요청은 403이고 아무것도 폐기하지 않는다", async () => {
    const real = await issue(w.studentA1.id);
    expect((await doLogout({ remember: real, origin: "https://evil.example" })).status).toBe(403);
    expect((await doLogout({ remember: real, secFetchSite: "cross-site" })).status).toBe(403);
    expect(await active(w.studentA1.id)).toBe(1);
  });
});

describe("요청 검사", () => {
  // 검사 순서와 경계값은 tests/unit/auth-request.test.ts가 고정한다. 여기서는 이 라우트가 공통 전처리를 거치고,
  // 거부된 요청이 토큰을 건드리지 않으며, 본문 없는 호출(allowEmpty)이 통하는지만 본다.
  it("스모크: cross-site 403 · JSON이 아니면 415(본문이 비어 있어도) · 4KB 초과 413, 토큰은 회전하지 않는다", async () => {
    const real = await issue(w.studentA1.id);
    expect((await use(real, { secFetchSite: "cross-site" })).status).toBe(403);
    expect((await use(real, { contentType: null })).status).toBe(415);
    expect((await use(real, { body: JSON.stringify({ pad: "x".repeat(5000) }) })).status).toBe(413);
    expect((await tokens(w.studentA1.id))[0].prevValidatorHash).toBeNull();

    const first = await use(real, { body: "" }); // 본문 없이 호출해도 된다
    expect(first.status).toBe(200);
    expect((await use(rememberOf(first)!, { body: "{}" })).status).toBe(200);
  });
});

describe("비밀이 저장·기록되지 않는다", () => {
  it("DB 어느 테이블에도 validator 평문이 없다 (remember_tokens·audit_log·notifications·sessions)", async () => {
    const v0 = rememberOf(await loginWith(CODE_A1, true))!;
    const v1 = rememberOf(await use(v0))!;
    at(REMEMBER_ROTATION_GRACE_MS + 1000);
    await use(v0); // 도난 경로: audit·notification 기록까지 거친다

    const { selector: s0, validator: val0 } = split(v0);
    const { validator: val1 } = split(v1);
    for (const secret of [val0, val1, v0, v1]) {
      for (const table of ["remember_tokens", "audit_log", "notifications", "sessions", "students", "login_attempts"]) {
        const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table} t WHERE t::text LIKE $1`, `%${secret}%`);
        expect(Number(rows[0].n), `${table} 에 ${secret.slice(0, 4)}…`).toBe(0);
      }
    }
    // selector는 remember_tokens에만 있다
    for (const table of ["audit_log", "notifications", "sessions"]) {
      const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table} t WHERE t::text LIKE $1`, `%${s0}%`);
      expect(Number(rows[0].n), table).toBe(0);
    }
    expect((await tokens(w.studentA1.id))[0].validatorHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("전체 폐기 (코드 재발급 #7이 쓴다)", () => {
  it("revokeAllRememberForStudent는 그 학생의 유효 토큰만 폐기하고 개수를 돌려준다", async () => {
    await issue(w.studentA1.id);
    await issue(w.studentA1.id);
    await issue(w.studentA2.id);
    expect(await revokeAllRememberForStudent(w.studentA1.id)).toBe(2);
    expect(await revokeAllRememberForStudent(w.studentA1.id)).toBe(0);
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await active(w.studentA2.id)).toBe(1);
  });
});

describe("동시 요청과 교착", () => {
  it("같은 학생이 remember:true로 동시에 로그인해도 500이 없고 유효 토큰은 3개를 넘지 않는다 (3건 × 6라운드)", async () => {
    for (let round = 0; round < 6; round++) {
      await clean();
      const statuses = (await Promise.all([1, 2, 3].map(() => loginWith(CODE_A1, true)))).map((r) => r.status);
      expect(statuses, `round ${round}`).toEqual([200, 200, 200]);
      expect(await active(w.studentA1.id), `round ${round}`).toBeLessThanOrEqual(3);
    }
  });

  it("4기기가 차 있는 학생의 로그인(LRU 폐기)·회전·도난 처리가 겹쳐도 교착이 없다", async () => {
    for (let round = 0; round < 4; round++) {
      await clean();
      const a = await issue(w.studentA1.id);
      const b = await issue(w.studentA1.id);
      const c = await issue(w.studentA1.id);
      const rotated = rememberOf(await use(a))!;
      at(REMEMBER_ROTATION_GRACE_MS + 1000);
      const results = await Promise.all([
        use(a), // 도난 판정: 전부 폐기
        use(b),
        use(c),
        use(rotated),
        loginWith(CODE_A1, true), // LRU 폐기
        loginWith(CODE_A1, true),
      ]);
      expect(results.map((r) => r.status).filter((s) => s !== 200 && s !== 401), `round ${round}`).toEqual([]);
      expect(await active(w.studentA1.id)).toBeLessThanOrEqual(3);
      vi.setSystemTime(T0);
    }
  });

  it("폐기와 회전이 동시에 들어오면 세션이 나오지 않는다", async () => {
    const v0 = await issue(w.studentA1.id);
    const res = await withUncommittedChange(w.studentA1.id, { revokedAt: new Date() }, () => use(v0));
    expect(res.status).toBe(401);
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
  });

  it("폐기와 유예 사용이 동시에 들어오면 폐기 뒤에 살아남는 세션이 없다", async () => {
    const v0 = await issue(w.studentA1.id);
    await use(v0); // 회전: v0은 직전 값, 30초 유예 안
    const before = await db.session.count({ where: { studentId: w.studentA1.id } });
    at(5_000);
    const res = await withUncommittedChange(w.studentA1.id, { revokedAt: new Date() }, () => use(v0));
    expect(res.status).toBe(401);
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(before);
  });
});

describe("잠금 순서: 모든 트랜잭션은 remember 토큰 행을 세션 행보다 먼저 잠근다 (ADR 0013)", () => {
  const order = (fn: unknown) => vi.mocked(fn as () => unknown).mock.invocationCallOrder[0];

  it("코드 로그인: 기존 remember 폐기 → remember 발급 → 세션 폐기·발급", async () => {
    const cookie = rememberOf(await loginWith(CODE_A1, true))!;
    const session = sessionOf(await use(cookie))!;
    vi.mocked(revokeRememberByCookie).mockClear();
    vi.mocked(issueRemember).mockClear();
    vi.mocked(revokeSession).mockClear();

    const res = await loginWith(CODE_A1, true, { session, remember: cookie });
    expect(res.status).toBe(200);
    expect(order(revokeRememberByCookie)).toBeLessThan(order(issueRemember));
    expect(order(issueRemember)).toBeLessThan(order(revokeSession));
  });

  it("로그아웃: remember 폐기 → 세션 폐기", async () => {
    const cookie = rememberOf(await loginWith(CODE_A1, true))!;
    const session = sessionOf(await use(cookie))!;
    vi.mocked(revokeRememberByCookie).mockClear();
    vi.mocked(revokeSession).mockClear();

    expect((await doLogout({ session, remember: cookie })).status).toBe(204);
    expect(order(revokeRememberByCookie)).toBeLessThan(order(revokeSession));
  });

  // 결정적 시나리오. 학생 행 잠금을 쥔 트랜잭션이 코드 로그인을 세션 INSERT에서 붙잡는다(세션 행 잠금은 이미 쥔 뒤).
  // 그 사이 도난 처리가 들어와 토큰 행을 잠근 채 같은 세션 행을 기다린다. 풀어 주면 로그인이 토큰 행을 원할 때 교차 대기가 된다.
  it("도난 처리와 코드 로그인(세션·remember 쿠키 동반)이 겹쳐도 교착이 없다", async () => {
    const v0 = await issue(w.studentA1.id);
    const rotation = await use(v0);
    const v1 = rememberOf(rotation)!;
    const previousSession = sessionOf(rotation)!;
    at(REMEMBER_ROTATION_GRACE_MS + 1000);

    let locked!: () => void;
    let release!: () => void;
    const lockedPromise = new Promise<void>((resolve) => (locked = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blocker = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM students WHERE id = ${w.studentA1.id}::uuid FOR UPDATE`;
        locked();
        await gate;
      },
      { timeout: 30_000 },
    );
    await lockedPromise;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const loginPending = loginWith(CODE_A1, false, { session: previousSession, remember: v1 });
    await sleep(1000); // 로그인이 해시를 끝내고 트랜잭션 안에서 막힌다
    const theftPending = use(v0);
    await sleep(500);
    release();
    await blocker;

    const [loginRes, theftRes] = await Promise.all([loginPending, theftPending]);
    expect([loginRes.status, theftRes.status]).toEqual([200, 401]);
  });
});

describe("유예 경로 재확인", () => {
  it("유예 판정 직후 다른 요청이 회전해 prev가 바뀌면 세션을 발급하지 않고 쿠키도 지우지 않는다", async () => {
    const v0 = await issue(w.studentA1.id);
    await use(v0); // 회전: v0은 직전 값, 30초 유예 안
    const before = await db.session.count({ where: { studentId: w.studentA1.id } });
    at(5_000);
    const res = await withUncommittedChange(
      w.studentA1.id,
      { prevValidatorHash: sha256("rotated-again-prev"), validatorHash: sha256("rotated-again-current"), lastUsedAt: new Date() },
      () => use(v0),
    );
    expect(res.status).toBe(401);
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(before);
    expect(await active(w.studentA1.id)).toBe(1);
  });
});

describe("알려진 오탐 (ADR 0013): 응답 유실 후 재시도", () => {
  it("회전 응답이 유실되면 30초 안 재시도는 세션만 받고, 브라우저에 남은 옛 값은 다음 사용에서 도난으로 처리된다", async () => {
    const v0 = await issue(w.studentA1.id);
    const lost = await use(v0); // 응답이 브라우저에 닿지 않았다: 브라우저는 v0을 그대로 갖고 있다
    expect(lost.status).toBe(200);
    at(10_000);
    const retry = await use(v0);
    expect(retry.status).toBe(200);
    expect(setCookie(retry, REMEMBER_COOKIE)).toBeUndefined(); // 새 토큰을 따로 발급하지 않는다

    at(REMEMBER_ROTATION_GRACE_MS + 1000);
    expect((await use(v0)).status).toBe(401);
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await db.notification.count({ where: { kind: "remember_reuse" } })).toBe(1);
  });
});

describe("코드 로그인과 기존 remember 쿠키", () => {
  it("X의 remember 쿠키가 남은 기기에서 Y가 remember:false로 로그인하면 X의 토큰을 폐기하고 쿠키를 지운다", async () => {
    const x = rememberOf(await loginWith(CODE_A1, true))!;
    const res = await loginWith(CODE_A2, false, { remember: x });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: false });
    expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    expect(await active(w.studentA1.id)).toBe(0);
    expect(await active(w.studentA2.id)).toBe(0);
    expect((await use(x)).status).toBe(401);
  });

  it("쿠키를 보내지 않은 remember:false 로그인은 remember 쿠키를 건드리지 않는다", async () => {
    const res = await loginWith(CODE_A1, false);
    expect(setCookie(res, REMEMBER_COOKIE)).toBeUndefined();
  });

  it("validator가 맞지 않는 쿠키로는 남의 토큰을 폐기할 수 없다 (쿠키 삭제는 내려준다)", async () => {
    const x = await issue(w.studentA1.id);
    const res = await loginWith(CODE_A2, false, { remember: `${split(x).selector}.${"A".repeat(43)}` });
    expect(res.status).toBe(200);
    expect(await active(w.studentA1.id)).toBe(1);
  });

  it("같은 기기에서 remember:true로 다시 로그인하면 이전 토큰을 폐기하고 새 토큰 하나만 남긴다", async () => {
    const first = rememberOf(await loginWith(CODE_A1, true))!;
    const res = await loginWith(CODE_A1, true, { remember: first });
    const second = rememberOf(res)!;
    expect(second).toBeDefined();
    expect(split(second).selector).not.toBe(split(first).selector);
    expect(await active(w.studentA1.id)).toBe(1);
    expect((await use(first)).status).toBe(401);
    expect((await use(second)).status).toBe(200);
  });

  it("다른 기기의 토큰은 건드리지 않는다", async () => {
    const other = await issue(w.studentA1.id);
    const mine = rememberOf(await loginWith(CODE_A1, true))!;
    await loginWith(CODE_A1, true, { remember: mine });
    expect(await active(w.studentA1.id)).toBe(2);
    expect((await use(other)).status).toBe(200);
  });
});

describe("로그아웃 실패 시에도 쿠키는 지운다", () => {
  it("DB 오류로 폐기에 실패하면 500이지만 두 쿠키 삭제 헤더가 함께 나간다", async () => {
    const spy = vi.spyOn(db, "$transaction").mockRejectedValueOnce(new Error("db down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await doLogout({ remember: "x", session: "y" });
      expect(res.status).toBe(500);
      expect(setCookie(res, SESSION_COOKIE)).toContain("Max-Age=0");
      expect(setCookie(res, REMEMBER_COOKIE)).toContain("Max-Age=0");
    } finally {
      spy.mockRestore();
      errors.mockRestore();
    }
  });
});
