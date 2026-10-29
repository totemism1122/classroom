import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as login } from "@/app/api/auth/student/route";
import { GET as me } from "@/app/api/me/route";
import { db } from "@/lib/db";
import { hashCode } from "@/modules/auth/code";
import { DID_COOKIE, generateDid } from "@/modules/auth/device";
import { DEVICE_MAX_FAILURES, IP_MAX_FAILURES, LOCK_MS, WINDOW_MS, limitKey } from "@/modules/auth/rate-limit";
import { findActiveSession, SESSION_COOKIE } from "@/modules/auth/session";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { createWorld, destroyWorld, type World } from "./auth-fixtures";

// 해시 호출 여부를 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/code", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/code")>();
  return { ...actual, hashCode: vi.fn(actual.hashCode) };
});
// /api/me 호출용: 쿠키 대신 변수로 세션 토큰을 준다. 로그인·로그아웃 라우트는 Cookie 헤더를 직접 읽는다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const CODE_A1 = "ABCD2345";
const CODE_A2 = "WXYZ6789";
const CODE_INACTIVE = "KMNP2345";
const CODE_B1 = "HJKM6789";
const WRONG = "ZZZZ2222"; // 형식은 맞지만 없는 코드
const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const SITE = "https://school.test";
const IP = "203.0.113.7";

let w: World;
beforeAll(async () => {
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  w = await createWorld("login");
  for (const [student, code] of [
    [w.studentA1, CODE_A1],
    [w.studentA2, CODE_A2],
    [w.inactiveA, CODE_INACTIVE],
    [w.studentB1, CODE_B1],
  ] as const) {
    await db.student.update({ where: { id: student.id }, data: { codeHash: await hashCode(code) } });
  }
  vi.mocked(hashCode).mockClear();
});
afterAll(async () => {
  await clean();
  await destroyWorld(w);
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await clean();
  cookie.token = undefined;
  vi.mocked(hashCode).mockClear();
});
afterEach(() => vi.useRealTimers());

async function clean() {
  await db.loginAttempt.deleteMany({});
  await db.auditLog.deleteMany({ where: { action: { startsWith: "student.login" } } });
  await db.notification.deleteMany({ where: { teacherId: w.teacherA.id } });
  await db.session.deleteMany({ where: { studentId: { in: [w.studentA1.id, w.studentA2.id, w.studentB1.id, w.inactiveA.id] } } });
}

type Opts = { did?: string; session?: string; ip?: string; ua?: string; origin?: string | null; raw?: string; body?: unknown };
function attempt(code: string, opts: Opts = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": opts.ua ?? IPAD_UA };
  const cookies = [opts.did && `${DID_COOKIE}=${opts.did}`, opts.session && `${SESSION_COOKIE}=${opts.session}`].filter(Boolean);
  if (cookies.length) headers.cookie = cookies.join("; ");
  if (opts.ip !== undefined) headers["x-forwarded-for"] = opts.ip;
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  const body = opts.raw ?? JSON.stringify(opts.body ?? { code });
  return login(new Request(`${SITE}/api/auth/student`, { method: "POST", headers, body }));
}

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const valueOf = (cookieLine: string | undefined) => cookieLine?.split(";")[0].split("=").slice(1).join("=");
const sessionOf = (res: Response) => valueOf(setCookie(res, SESSION_COOKIE));
const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
const ipRow = (ip: string) => db.loginAttempt.findUnique({ where: { key: limitKey("student:ip", ip) } });
const deviceRow = (did: string) => db.loginAttempt.findUnique({ where: { key: limitKey("student:did", did) } });

async function failTimes(n: number, opts: Opts = {}, code = WRONG) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await attempt(code, opts)).status);
  return statuses;
}

describe("정상 로그인", () => {
  it("200 {courseId} + 세션 쿠키(HttpOnly·Secure·SameSite=Lax·Max-Age 12h·Path=/) + did 쿠키", async () => {
    const res = await attempt(CODE_A1, { ip: IP });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const session = setCookie(res, SESSION_COOKIE)!;
    expect(session.split("; ")).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^${SESSION_COOKIE}=.{43}$`)), "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=43200", "Path=/"]),
    );
    expect(session).not.toMatch(/Domain=/i);

    const did = setCookie(res, DID_COOKIE)!;
    expect(did.split("; ")).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^${DID_COOKIE}=[A-Za-z0-9_-]{22}$`)), "HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${365 * 24 * 3600}`]),
    );

    const row = await findActiveSession(sessionOf(res)!);
    expect(row).toMatchObject({ studentId: w.studentA1.id, mfaPending: false });
  });

  it("소문자·공백·하이픈이 섞인 입력도 성공한다", async () => {
    for (const input of ["abcd2345", "abcd-2345", " ab cd - 23 45 ", "ABCD 2345"]) {
      const res = await attempt(input, { ip: IP });
      expect(res.status, input).toBe(200);
      expect(await res.json()).toEqual({ courseId: w.courseA.id });
    }
  });

  it("로그인한 세션으로 /api/me가 통하고, 로그아웃하면 그 세션은 401이다", async () => {
    const token = sessionOf(await attempt(CODE_A1))!;
    cookie.token = token;
    expect((await me()).status).toBe(200);

    const out = await logout(new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${token}` } }));
    expect(out.status).toBe(204);
    const cleared = setCookie(out, SESSION_COOKIE)!;
    expect(cleared.split("; ")).toEqual(expect.arrayContaining([`${SESSION_COOKIE}=`, "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax", "Path=/"]));
    expect((await me()).status).toBe(401);
    expect(await findActiveSession(token)).toBeNull();
  });

  it("세션이 없어도 로그아웃은 쿠키를 지우고 204", async () => {
    const out = await logout(new Request(`${SITE}/api/auth/logout`, { method: "POST" }));
    expect(out.status).toBe(204);
    expect(setCookie(out, SESSION_COOKIE)).toContain("Max-Age=0");
    const forged = await logout(new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: { cookie: `${SESSION_COOKIE}=forged` } }));
    expect(forged.status).toBe(204);
  });

  it("성공하면 기존 세션을 폐기하고 새 세션을 준다 (세션 고정 방지)", async () => {
    const first = sessionOf(await attempt(CODE_A1))!;
    const second = sessionOf(await attempt(CODE_A1, { session: first }))!;
    expect(second).not.toBe(first);
    expect(await findActiveSession(first)).toBeNull();
    expect(await findActiveSession(second)).not.toBeNull();
    expect(await db.session.count({ where: { studentId: w.studentA1.id, revokedAt: null } })).toBe(1);
  });

  it("성공하면 그 기기의 실패 기록이 지워진다 (IP 기록은 남는다)", async () => {
    const did = generateDid();
    await failTimes(3, { did, ip: IP });
    expect((await deviceRow(did))?.failCount).toBe(3);
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(200);
    expect(await deviceRow(did)).toBeNull();
    expect((await ipRow(IP))?.failCount).toBe(3);
  });
});

describe("실패 응답", () => {
  it("없는 코드·inactive 학생·형식 오류가 모두 같은 401 invalid_code", async () => {
    const bodies = [];
    for (const code of [WRONG, CODE_INACTIVE, "0OIL1234", "짧음"]) {
      const res = await attempt(code, { ip: IP });
      expect(res.status, code).toBe(401);
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0]).toEqual({ error: { code: "invalid_code", message: expect.any(String) } });
    expect(await db.session.count({ where: { studentId: w.inactiveA.id } })).toBe(0);
  });

  it("Origin이 요청 Host와 다르면 403이고 실패로 세지 않는다", async () => {
    const res = await attempt(CODE_A1, { origin: "https://evil.example", ip: IP });
    expect(res.status).toBe(403);
    expect(await db.loginAttempt.count()).toBe(0);
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
    expect((await attempt(CODE_A1, { origin: null, ip: IP })).status).toBe(200); // Origin 없음은 통과
  });

  it("본문이 JSON이 아니거나 code가 문자열이 아니면 400이고 실패로 세지 않는다", async () => {
    for (const opts of [{ raw: "not json" }, { raw: "" }, { raw: "null" }, { body: {} }, { body: { code: 12345678 } }, { body: ["ABCD2345"] }]) {
      const res = await attempt("", { ip: IP, ...opts });
      expect(res.status, JSON.stringify(opts)).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect(await db.loginAttempt.count()).toBe(0);
  });
});

describe("기기 키 rate limit (5회 / 15분)", () => {
  it("5회 실패 후 6회째부터 429 + Retry-After, 올바른 코드도 막힌다", async () => {
    const did = generateDid();
    expect(await failTimes(DEVICE_MAX_FAILURES, { did, ip: IP })).toEqual([401, 401, 401, 401, 401]);

    const res = await attempt(CODE_A1, { did, ip: IP });
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("too_many_attempts");
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(LOCK_MS / 1000);
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
  });

  it("잠금 15분이 지나면 풀리고, 그 뒤 실패는 새 창에서 센다 (가짜 시계)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2094-04-01T09:00:00+09:00");
    vi.setSystemTime(start);
    const did = generateDid();
    await failTimes(DEVICE_MAX_FAILURES, { did, ip: IP });

    vi.setSystemTime(new Date(start.getTime() + LOCK_MS - 1000));
    const stillLocked = await attempt(CODE_A1, { did, ip: IP });
    expect(stillLocked.status).toBe(429);
    expect(Number(stillLocked.headers.get("retry-after"))).toBe(1);

    vi.setSystemTime(new Date(start.getTime() + LOCK_MS));
    expect((await failTimes(1, { did, ip: IP }))[0]).toBe(401);
    expect((await deviceRow(did))?.failCount).toBe(1);
    expect((await deviceRow(did))?.lockedUntil).toBeNull();
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(200);
  });

  it("잠기기 전에 창(15분)이 지나면 카운트가 리셋된다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2094-04-01T09:00:00+09:00");
    vi.setSystemTime(start);
    const did = generateDid();
    await failTimes(DEVICE_MAX_FAILURES - 1, { did, ip: IP });

    vi.setSystemTime(new Date(start.getTime() + WINDOW_MS));
    expect(await failTimes(DEVICE_MAX_FAILURES - 1, { did, ip: IP })).toEqual([401, 401, 401, 401]);
    const row = await deviceRow(did);
    expect(row?.failCount).toBe(DEVICE_MAX_FAILURES - 1);
    expect(row?.lockedUntil).toBeNull();
    expect(row?.windowStartedAt.getTime()).toBe(start.getTime() + WINDOW_MS);
  });

  it("다른 did(같은 IP)는 영향이 없다", async () => {
    const locked = generateDid();
    const other = generateDid();
    await failTimes(DEVICE_MAX_FAILURES, { did: locked, ip: IP });
    expect((await attempt(CODE_A1, { did: locked, ip: IP })).status).toBe(429);
    expect((await attempt(CODE_A2, { did: other, ip: IP })).status).toBe(200);
  });

  it("형식 오류 입력도 실패 횟수에 포함되고 해시를 부르지 않는다", async () => {
    const did = generateDid();
    const malformed = ["0000", "0OIL1234", "abc", "ABCD234", "ABCD23456"]; // 0·O·1·I·L 포함, 짧음, 김
    expect(malformed).toHaveLength(DEVICE_MAX_FAILURES);
    for (const bad of malformed) expect((await attempt(bad, { did, ip: IP })).status, bad).toBe(401);
    expect((await deviceRow(did))?.failCount).toBe(DEVICE_MAX_FAILURES);
    expect(hashCode).not.toHaveBeenCalled();
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(429);
  });

  it("잠겨 있는 동안에는 해시를 계산하지 않는다", async () => {
    const did = generateDid();
    await failTimes(DEVICE_MAX_FAILURES, { did, ip: IP }, "0OIL1234");
    vi.mocked(hashCode).mockClear();
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(429);
    expect((await attempt(WRONG, { did, ip: IP })).status).toBe(429);
    expect(hashCode).not.toHaveBeenCalled();
  });

  it("형식이 맞는 코드는 해시를 한 번 부른다", async () => {
    await attempt(WRONG, { ip: IP });
    expect(hashCode).toHaveBeenCalledTimes(1);
    expect(hashCode).toHaveBeenCalledWith(WRONG);
  });

  it("형식이 틀린 did 쿠키는 키로 쓰지 않고 새 did를 준다", async () => {
    const res = await attempt(WRONG, { did: "bad did!", ip: IP });
    expect(res.status).toBe(401);
    expect(await db.loginAttempt.count()).toBe(1); // IP 행뿐
    expect(valueOf(setCookie(res, DID_COOKIE))).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("유효한 did는 그대로 다시 준다 (만료 갱신)", async () => {
    const did = generateDid();
    expect(valueOf(setCookie(await attempt(WRONG, { did }), DID_COOKIE))).toBe(did);
  });

  it("동시 실패 10건이 유실 없이 모두 센다", async () => {
    const did = generateDid();
    const results = await Promise.all(Array.from({ length: 10 }, () => attempt("0OIL1234", { ip: IP, did })));
    // 일부는 잠금 확인에서 이미 429일 수 있으므로, 401과 429의 합이 10이고 센 횟수는 401의 수와 같다.
    const counted = results.filter((r) => r.status === 401).length;
    expect(counted + results.filter((r) => r.status === 429).length).toBe(10);
    expect((await deviceRow(did))?.failCount).toBe(counted);
    expect((await ipRow(IP))?.failCount).toBe(counted);
  });

  it("did 없는 동시 실패 10건 → IP 행 fail_count 10", async () => {
    await Promise.all(Array.from({ length: 10 }, () => attempt("0OIL1234", { ip: IP })));
    expect((await ipRow(IP))?.failCount).toBe(10);
  });
});

describe("IP 상한 (15분 200회)", () => {
  it("did 없는 요청 200건 → IP 잠금, 기기 키 행은 생기지 않는다", async () => {
    const statuses = await failTimes(IP_MAX_FAILURES, { ip: IP }, "0OIL1234");
    expect(new Set(statuses)).toEqual(new Set([401]));
    expect(await db.loginAttempt.count()).toBe(1);
    expect((await ipRow(IP))?.lockedUntil).not.toBeNull();

    const res = await attempt(CODE_A1, { ip: IP });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);

    // 다른 IP는 영향이 없다
    expect((await attempt(CODE_A1, { ip: "198.51.100.9" })).status).toBe(200);
    const locked = await db.auditLog.findMany({ where: { action: "student.login.locked" } });
    expect(locked.map((a) => a.meta)).toEqual([{ scope: "ip" }]);
  });

  it("did를 바꿔 가며 보내도 IP 합계가 200이면 잠긴다 (쿠키를 지워도 우회 불가)", async () => {
    for (let i = 0; i < IP_MAX_FAILURES / 4; i++) await failTimes(4, { did: generateDid(), ip: IP }, "0OIL1234");
    const res = await attempt(CODE_A1, { did: generateDid(), ip: IP });
    expect(res.status).toBe(429);
  });

  it("X-Forwarded-For는 맨 오른쪽 값을 쓴다 (왼쪽을 바꿔도 같은 IP)", async () => {
    await attempt(WRONG, { ip: "1.1.1.1, 203.0.113.7" });
    await attempt(WRONG, { ip: "2.2.2.2, 203.0.113.7" });
    expect((await ipRow("203.0.113.7"))?.failCount).toBe(2);
    expect(await ipRow("1.1.1.1")).toBeNull();
  });

  it("X-Forwarded-For가 없으면 unknown 하나로 묶는다", async () => {
    await attempt(WRONG);
    await attempt(WRONG, { ip: "" });
    expect((await ipRow("unknown"))?.failCount).toBe(2);
  });
});

describe("감사 · 알림", () => {
  it("성공은 student.login(meta: 기기 요약)로 남는다", async () => {
    await attempt(CODE_A1, { ip: IP });
    const rows = await db.auditLog.findMany({ where: { action: "student.login" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "student", actorId: w.studentA1.id, courseId: w.courseA.id, meta: { ua: "iPad Safari" } });
  });

  it("실패는 하나씩 남기지 않고, 잠금이 걸리는 순간 한 번만 student.login.locked(scope: device)로 남긴다", async () => {
    const did = generateDid();
    await failTimes(DEVICE_MAX_FAILURES - 1, { did, ip: IP });
    expect(await db.auditLog.count({ where: { action: { startsWith: "student.login" } } })).toBe(0);
    await failTimes(1, { did, ip: IP });
    await failTimes(3, { did, ip: IP }); // 잠긴 뒤 시도
    const rows = await db.auditLog.findMany({ where: { action: { startsWith: "student.login" } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "system", actorId: null, action: "student.login.locked", meta: { scope: "device" } });
  });

  it("같은 학생의 활성 세션이 2개가 되면 담당 교사에게 duplicate_session 알림 1건, 읽기 전에는 더 만들지 않는다", async () => {
    await attempt(CODE_A1);
    expect(await db.notification.count({ where: { studentId: w.studentA1.id } })).toBe(0);

    await attempt(CODE_A1); // 쿠키 없이: 두 번째 기기
    const first = await db.notification.findMany({ where: { studentId: w.studentA1.id } });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ teacherId: w.teacherA.id, courseId: w.courseA.id, kind: "duplicate_session", readAt: null });
    expect(first[0].body).toContain("1번");

    await attempt(CODE_A1); // 세 번째 기기
    expect(await db.notification.count({ where: { studentId: w.studentA1.id } })).toBe(1);

    await db.notification.update({ where: { id: first[0].id }, data: { readAt: new Date() } });
    await attempt(CODE_A1);
    expect(await db.notification.count({ where: { studentId: w.studentA1.id } })).toBe(2);
  });

  it("다른 학생의 로그인은 알림에 영향이 없고, 기존 세션을 들고 다시 로그인하면 중복이 아니다", async () => {
    const token = sessionOf(await attempt(CODE_A1))!;
    await attempt(CODE_A2);
    await attempt(CODE_A1, { session: token });
    expect(await db.notification.count()).toBe(0);
  });

  it("audit_log·login_attempts 전체에 입력한 코드(원문·소문자·정규화본)가 없다", async () => {
    const did = generateDid();
    const inputs = [CODE_A1.toLowerCase(), " abcd-2345 ", CODE_A1, WRONG, WRONG.toLowerCase(), "zzzz-2222", "0oil-1234"];
    for (const input of inputs) await attempt(input, { did, ip: IP });
    await failTimes(DEVICE_MAX_FAILURES, { did: generateDid(), ip: IP }, WRONG.toLowerCase());

    const dump = JSON.stringify([await db.auditLog.findMany(), await db.loginAttempt.findMany(), await db.notification.findMany()]);
    const needles = new Set<string>();
    for (const input of [...inputs, "zzzz2222", "abcd2345"]) {
      needles.add(input);
      needles.add(input.trim());
      needles.add(input.toLowerCase().replace(/[\s-]+/g, ""));
      needles.add(input.toUpperCase().replace(/[\s-]+/g, ""));
    }
    for (const needle of needles) expect(dump.includes(needle), needle).toBe(false);
    expect(dump).not.toContain(IP);
    expect(dump).not.toContain(did);
  });
});
