import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as login } from "@/app/api/auth/student/route";
import { GET as me } from "@/app/api/me/route";
import { db } from "@/lib/db";
import { seoulEpochDay } from "@/lib/time";
import { record } from "@/modules/audit";
import { hashCode } from "@/modules/auth/code";
import { DID_COOKIE, generateDid, parseDeviceCookie, signDid } from "@/modules/auth/device";
import { normalizeIp } from "@/modules/auth/request-info";
import { DEVICE_MAX_FAILURES, HASH_CONCURRENCY, HASH_QUEUE, IP_MAX_FAILURES, TRUSTED_BYPASS_MAX, LOCK_MS, WINDOW_MS, limitKey } from "@/modules/auth/rate-limit";
import { findActiveSession, SESSION_COOKIE } from "@/modules/auth/session";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { createWorld, destroyWorld, type World } from "./auth-fixtures";

// 해시 호출 여부를 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/code", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/code")>();
  return { ...actual, hashCode: vi.fn(actual.hashCode) };
});
// 성공 경로의 audit 기록을 실패시켜 보려고 실제 구현을 감싼다.
vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return { ...actual, record: vi.fn(actual.record) };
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

// 신뢰 기기 쿠키 값(발급일은 호출 시점의 서울 날짜, 가짜 시계 아래에서는 그 시계의 날짜)
const trust = (did: string, day = seoulEpochDay(new Date())) => signDid(did, day);
const parse = (value: string | undefined) => parseDeviceCookie(value, seoulEpochDay(new Date()));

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

type Opts = {
  /** did 쿠키 값 그대로 (신뢰 기기는 trust(did)) */
  did?: string;
  session?: string;
  ip?: string;
  ua?: string;
  origin?: string | null;
  raw?: string;
  body?: unknown;
  contentType?: string | null;
  secFetchSite?: string;
  extraHeaders?: Record<string, string>;
};
function attempt(code: string, opts: Opts = {}) {
  const headers: Record<string, string> = { "user-agent": opts.ua ?? IPAD_UA, ...opts.extraHeaders };
  if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
  if (opts.secFetchSite) headers["sec-fetch-site"] = opts.secFetchSite;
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

// 실제 200건을 보내지 않고 IP 행에 실패 횟수를 미리 넣는다. 실제 200건 경로는 별도 테스트가 한 번 돈다.
async function seedIpFailures(ip: string, failCount: number, lockedUntil: Date | null = null) {
  await db.loginAttempt.create({ data: { key: limitKey("student:ip", normalizeIp(ip)), failCount, windowStartedAt: new Date(), lockedUntil } });
}

async function failTimes(n: number, opts: Opts = {}, code = WRONG) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await attempt(code, opts)).status);
  return statuses;
}

describe("정상 로그인", () => {
  it("200 {courseId} + 세션 쿠키(HttpOnly·Secure·SameSite=Lax·Max-Age 12h·Path=/) + did 쿠키", async () => {
    const res = await attempt(CODE_A1, { ip: IP });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: false });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const session = setCookie(res, SESSION_COOKIE)!;
    expect(session.split("; ")).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^${SESSION_COOKIE}=.{43}$`)), "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=43200", "Path=/"]),
    );
    expect(session).not.toMatch(/Domain=/i);

    const did = setCookie(res, DID_COOKIE)!;
    expect(did.split("; ")).toEqual(
      expect.arrayContaining([expect.stringMatching(new RegExp(`^${DID_COOKIE}=[A-Za-z0-9_-]{22}\.[0-9]+\.[A-Za-z0-9_-]{43}$`)), "HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${365 * 24 * 3600}`]),
    );

    const row = await findActiveSession(sessionOf(res)!);
    expect(row).toMatchObject({ studentId: w.studentA1.id, mfaPending: false });
  });

  it("소문자·공백·하이픈이 섞인 입력도 성공한다", async () => {
    for (const input of ["abcd2345", "abcd-2345", " ab cd - 23 45 ", "ABCD 2345"]) {
      const res = await attempt(input, { ip: IP });
      expect(res.status, input).toBe(200);
      expect(await res.json()).toEqual({ courseId: w.courseA.id, remember: false });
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

  it("did를 바꿔 가며 보내도 IP 합계가 한도에 닿으면 잠긴다 (쿠키를 지워도 우회 불가)", async () => {
    await seedIpFailures(IP, IP_MAX_FAILURES - 1);
    expect((await attempt(WRONG, { did: generateDid(), ip: IP })).status).toBe(401); // 200번째 실패가 잠금을 건다
    expect((await ipRow(IP))?.lockedUntil).not.toBeNull();
    expect((await attempt(CODE_A1, { did: generateDid(), ip: IP })).status).toBe(429);
  });

  it("IPv6는 /64로 묶고, IPv4-mapped는 IPv4와 같은 키다", async () => {
    await attempt(WRONG, { ip: "2001:db8:1:2:aaaa::1" });
    await attempt(WRONG, { ip: "2001:0DB8:1:2:bbbb:cccc:dddd:eeee" });
    expect((await ipRow("2001:db8:1:2::/64"))?.failCount).toBe(2);
    await attempt(WRONG, { ip: "::ffff:198.51.100.9" });
    await attempt(WRONG, { ip: "198.51.100.9" });
    expect((await ipRow("198.51.100.9"))?.failCount).toBe(2);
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

describe("신뢰 기기 (ADR 0012 보강)", () => {
  const lockIp = (ip = IP) => seedIpFailures(ip, IP_MAX_FAILURES, new Date(Date.now() + 10 * 60_000));

  it("성공한 기기는 서명된 did(<did>.<tag>)를 받는다", async () => {
    const res = await attempt(CODE_A1, { ip: IP });
    const value = valueOf(setCookie(res, DID_COOKIE))!;
    const parsed = parse(value);
    expect(parsed?.trusted).toBe(true);
    expect(value).toBe(trust(parsed!.did));
  });

  it("IP가 잠긴 상태에서 신뢰 did + 올바른 코드는 200이다", async () => {
    const did = generateDid();
    await lockIp();
    const res = await attempt(CODE_A1, { did: trust(did), ip: IP });
    expect(res.status).toBe(200);
    expect(parse(valueOf(setCookie(res, DID_COOKIE)))).toMatchObject({ did, trusted: true });
  });

  it("같은 상태에서 일반 did + 올바른 코드는 429, did 없이도 429", async () => {
    await lockIp();
    expect((await attempt(CODE_A1, { did: generateDid(), ip: IP })).status).toBe(429);
    expect((await attempt(CODE_A1, { ip: IP })).status).toBe(429);
  });

  it("위조·다른 did의 tag는 일반 did로 강등되어 IP 잠금을 받는다", async () => {
    const did = generateDid();
    const other = generateDid();
    await lockIp();
    const forged = [`${did}.${"A".repeat(43)}`, `${did}.`, `${did}.${trust(other).split(".")[1]}`, `${did}.${trust(other).split(".")[1]}.${trust(other).split(".")[2]}`, `${did}.x.y`];
    for (const value of forged) {
      const res = await attempt(CODE_A1, { did: value, ip: IP });
      expect(res.status, value).toBe(429);
    }
  });

  it("위조 tag로 보낸 실패는 tag를 뺀 did의 기기 행에 세고, 응답 쿠키는 서명 없는 did다", async () => {
    const did = generateDid();
    const forged = `${did}.${"A".repeat(43)}`;
    await failTimes(DEVICE_MAX_FAILURES, { did: forged, ip: IP });
    expect((await deviceRow(did))?.failCount).toBe(DEVICE_MAX_FAILURES);
    const res = await attempt(WRONG, { did: forged, ip: IP });
    expect(res.status).toBe(429);
    expect(valueOf(setCookie(res, DID_COOKIE))).toBe(did);
  });

  it("did 부분이 형식에 맞지 않으면 신뢰하지 않고 새 did를 발급한다", async () => {
    await lockIp();
    const res = await attempt(CODE_A1, { did: "short.tag", ip: IP });
    expect(res.status).toBe(429);
    expect(valueOf(setCookie(res, DID_COOKIE))).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("신뢰 did로 5회 실패하면 기기 잠금 429이고, 같은 did의 일반 쿠키도 같은 기기 행이라 막힌다", async () => {
    const did = generateDid();
    expect(await failTimes(DEVICE_MAX_FAILURES, { did: trust(did), ip: IP })).toEqual([401, 401, 401, 401, 401]);
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(429);
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(429);
    expect(await db.loginAttempt.count({ where: { key: limitKey("student:did", did) } })).toBe(1);
  });

  it("신뢰 did의 실패도 IP 카운트에 들어가고, 잠긴 IP에서도 401로 센다", async () => {
    const did = generateDid();
    await failTimes(3, { did: trust(did), ip: IP });
    expect((await ipRow(IP))?.failCount).toBe(3);
    expect((await deviceRow(did))?.failCount).toBe(3);

    await db.loginAttempt.deleteMany({});
    await lockIp();
    expect((await attempt(WRONG, { did: trust(did), ip: IP })).status).toBe(401);
    expect((await ipRow(IP))?.failCount).toBe(IP_MAX_FAILURES + 1);
  });

  it("실패 응답은 신뢰 표시를 유지한다 (신뢰 did는 서명된 채로, 일반 did는 그대로)", async () => {
    const did = generateDid();
    expect(valueOf(setCookie(await attempt(WRONG, { did: trust(did), ip: IP }), DID_COOKIE))).toBe(trust(did));
    expect(valueOf(setCookie(await attempt(WRONG, { did, ip: IP }), DID_COOKIE))).toBe(did);
  });
});

describe("요청 검증 (CSRF·본문 크기)", () => {
  it("Content-Type이 application/json이 아니면 415이고 실패로 세지 않는다 (파라미터·대소문자는 허용)", async () => {
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", null]) {
      const res = await attempt(CODE_A1, { contentType, ip: IP });
      expect(res.status, String(contentType)).toBe(415);
      expect(await errorCode(res)).toBe("unsupported_media_type");
    }
    expect(await db.loginAttempt.count()).toBe(0);
    for (const contentType of ["application/json; charset=utf-8", "Application/JSON", " application/json ;charset=UTF-8"]) {
      expect((await attempt(CODE_A1, { contentType, ip: IP })).status, contentType).toBe(200);
    }
  });

  it("Sec-Fetch-Site: cross-site는 403 (same-origin·same-site·none은 통과)", async () => {
    const res = await attempt(CODE_A1, { secFetchSite: "cross-site", ip: IP });
    expect(res.status).toBe(403);
    expect(await db.loginAttempt.count()).toBe(0);
    expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(0);
    for (const site of ["same-origin", "same-site", "none"]) {
      expect((await attempt(CODE_A1, { secFetchSite: site, ip: IP })).status, site).toBe(200);
    }
  });

  it("Content-Length가 4KB를 넘으면 읽기 전에 413이고 실패로 세지 않는다", async () => {
    const res = await attempt("", { raw: JSON.stringify({ code: "A".repeat(5000) }), ip: IP });
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe("payload_too_large");

    // 선언만 큰 경우: 본문을 읽지 않고 거부한다
    const declared = await attempt("", { raw: "{}", extraHeaders: { "content-length": "999999" }, ip: IP });
    expect(declared.status).toBe(413);
    expect(await db.loginAttempt.count()).toBe(0);
  });

  it("chunked로 큰 본문은 읽는 도중 끊고 413이다", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 100) return controller.close();
        pulled++;
        controller.enqueue(chunk);
      },
    });
    const req = new Request(`${SITE}/api/auth/student`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await login(req);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(20); // 100KB를 다 읽지 않았다
    expect(await db.loginAttempt.count()).toBe(0);
  });

  it("4KB 이하 본문은 통과한다", async () => {
    const res = await attempt("", { raw: JSON.stringify({ code: "z".repeat(3000) }), ip: IP });
    expect(res.status).toBe(401);
  });
});

describe("로그아웃 CSRF", () => {
  const out = (headers: Record<string, string>) => logout(new Request(`${SITE}/api/auth/logout`, { method: "POST", headers }));

  it("Origin이 다르면 403이고 세션은 폐기되지 않는다", async () => {
    const token = sessionOf(await attempt(CODE_A1))!;
    const res = await out({ cookie: `${SESSION_COOKIE}=${token}`, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await findActiveSession(token)).not.toBeNull();
  });

  it("Sec-Fetch-Site: cross-site면 403이고 세션은 폐기되지 않는다", async () => {
    const token = sessionOf(await attempt(CODE_A1))!;
    const res = await out({ cookie: `${SESSION_COOKIE}=${token}`, "sec-fetch-site": "cross-site" });
    expect(res.status).toBe(403);
    expect(await findActiveSession(token)).not.toBeNull();
  });

  it("같은 Origin이면 로그아웃된다", async () => {
    const token = sessionOf(await attempt(CODE_A1))!;
    const res = await out({ cookie: `${SESSION_COOKIE}=${token}`, origin: SITE, "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(204);
    expect(await findActiveSession(token)).toBeNull();
  });
});

describe("해시 게이트 (라우트 수준)", () => {
  it("동시 55건 → 정확히 1건이 503 busy + Retry-After, 그 503은 실패 횟수를 늘리지 않는다", async () => {
    const actual = await vi.importActual<typeof import("@/modules/auth/code")>("@/modules/auth/code");
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    vi.mocked(hashCode).mockImplementation(async (code) => {
      await opened; // 해시가 끝나지 않는 상태를 만들어 게이트에 요청을 쌓는다
      return actual.hashCode(code);
    });
    try {
      const total = HASH_CONCURRENCY + HASH_QUEUE + 1;
      const settled: Response[] = [];
      const all = Array.from({ length: total }, () => attempt(WRONG, { ip: IP }).then((r) => (settled.push(r), r)));

      // 해시가 막혀 있는 동안 응답이 나오는 것은 게이트가 거부한 요청뿐이다.
      await vi.waitFor(() => expect(settled).toHaveLength(1), { timeout: 30_000, interval: 50 });
      const busy = settled[0];
      expect(busy.status).toBe(503);
      expect(await errorCode(busy.clone())).toBe("busy");
      expect(Number(busy.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(hashCode).toHaveBeenCalledTimes(HASH_CONCURRENCY);

      open();
      const results = await Promise.all(all);
      expect(results.filter((r) => r.status === 503)).toHaveLength(1);
      expect(results.filter((r) => r.status === 401)).toHaveLength(total - 1);
      expect(hashCode).toHaveBeenCalledTimes(total - 1);
      expect((await ipRow(IP))?.failCount).toBe(total - 1);
    } finally {
      open();
      vi.mocked(hashCode).mockImplementation(actual.hashCode);
    }
  });
});

describe("성공 경로의 원자성", () => {
  it("트랜잭션이 실패하면 기기 실패 기록도 지워지지 않는다 (지우기는 커밋 뒤)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const did = generateDid();
      await failTimes(3, { did, ip: IP });
      vi.mocked(record).mockRejectedValueOnce(new Error("audit down"));
      expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(500);
      expect((await deviceRow(did))?.failCount).toBe(3);
      expect(await db.loginAttempt.count({ where: { key: limitKey("student:trust-issue", w.studentA1.id) } })).toBe(0); // 발급 카운트도 되돌려졌다
    } finally {
      spy.mockRestore();
    }
  });

  it("audit 기록이 실패하면 새 세션이 남지 않고, 기존 세션도 폐기되지 않는다", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const previous = sessionOf(await attempt(CODE_A1))!;
      vi.mocked(record).mockRejectedValueOnce(new Error("audit down"));
      const res = await attempt(CODE_A1, { session: previous, ip: IP });
      expect(res.status).toBe(500);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(1);
      expect(await findActiveSession(previous)).not.toBeNull();
      expect(await db.notification.count({ where: { studentId: w.studentA1.id } })).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("두 번째 기기 로그인에서 audit이 실패하면 세션도 알림도 만들어지지 않는다", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await attempt(CODE_A1);
      vi.mocked(record).mockRejectedValueOnce(new Error("audit down"));
      expect((await attempt(CODE_A1)).status).toBe(500);
      expect(await db.session.count({ where: { studentId: w.studentA1.id } })).toBe(1);
      expect(await db.notification.count({ where: { studentId: w.studentA1.id } })).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("신뢰 기기 예산 (ADR 0012 보강)", () => {
  const DAY = 24 * 3600_000;
  const START = new Date("2094-04-01T09:00:00+09:00");
  const START_DAY = seoulEpochDay(START);
  const bypassRow = (did: string) => db.loginAttempt.findUnique({ where: { key: limitKey("student:trusted-bypass", did) } });
  const issueRow = (studentId: string) => db.loginAttempt.findUnique({ where: { key: limitKey("student:trust-issue", studentId) } });
  const isSigned = (res: Response) => parse(valueOf(setCookie(res, DID_COOKIE)))?.trusted === true;
  const lockIp = (until = new Date(Date.now() + 200 * DAY)) => seedIpFailures(IP, IP_MAX_FAILURES, until);

  // 신뢰 did 하나로 [남의 코드 4회 실패 → 자기 코드 1회 성공]을 되풀이한다 (IP는 잠겨 있다).
  async function cycle(did: string, rounds: number) {
    const statuses: number[] = [];
    for (let i = 0; i < rounds; i++) {
      statuses.push(...(await failTimes(4, { did: trust(did), ip: IP })));
      statuses.push((await attempt(CODE_A1, { did: trust(did), ip: IP })).status);
    }
    return statuses;
  }
  // 면제 시도 10회를 채운다. 기기 잠금(5회)에 걸리지 않도록 중간에 성공으로 기기 행을 지운다.
  async function burnBypass(did: string) {
    await cycle(did, 2);
    expect((await bypassRow(did))?.failCount).toBe(TRUSTED_BYPASS_MAX);
  }

  it("재현: 성공으로 기기 행을 지워 가며 시도해도 면제 시도 10회 뒤에는 429다 (IP가 잠겨 있을 때)", async () => {
    const did = generateDid();
    await lockIp();

    expect(await cycle(did, 2)).toEqual([401, 401, 401, 401, 200, 401, 401, 401, 401, 200]);
    expect(await deviceRow(did)).toBeNull(); // 성공이 기기 행을 지웠다
    expect((await bypassRow(did))?.failCount).toBe(TRUSTED_BYPASS_MAX); // 면제 카운터는 성공해도 남는다

    for (const code of [CODE_A1, WRONG, CODE_A1]) {
      const res = await attempt(code, { did: trust(did), ip: IP });
      expect(res.status, code).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    const locked = await db.auditLog.findMany({ where: { action: "student.login.locked" } });
    expect(locked.map((a) => a.meta)).toEqual([{ scope: "trusted-bypass" }]);
  });

  it("면제 시도를 다 쓴 did는 해시를 부르지 않고 거부된다", async () => {
    const did = generateDid();
    await lockIp();
    await burnBypass(did);
    vi.mocked(hashCode).mockClear();
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(429);
    expect(hashCode).not.toHaveBeenCalled();
  });

  it("동시 30건: 면제 시도는 해시 전에 먼저 세므로 처리되는 것은 최대 10건이고 해시도 최대 10회다", async () => {
    const did = generateDid();
    await lockIp();
    const results = await Promise.all(Array.from({ length: 30 }, () => attempt(WRONG, { did: trust(did), ip: IP })));
    const processed = results.filter((r) => r.status === 401 || r.status === 503);
    const refused = results.filter((r) => r.status === 429);
    expect(processed.length).toBeLessThanOrEqual(TRUSTED_BYPASS_MAX);
    expect(processed.length + refused.length).toBe(30);
    expect(refused.length).toBeGreaterThanOrEqual(30 - TRUSTED_BYPASS_MAX);
    expect(vi.mocked(hashCode).mock.calls.length).toBeLessThanOrEqual(TRUSTED_BYPASS_MAX);
  });

  it("IP가 잠기지 않았으면 신뢰 did도 면제 카운터를 건드리지 않는다 (일반 IP 카운터가 막는다)", async () => {
    const did = generateDid();
    await failTimes(3, { did: trust(did), ip: IP });
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(200);
    expect(await bypassRow(did)).toBeNull();
  });

  it("일반 did는 잠긴 IP에서 면제 카운터 없이 429다", async () => {
    const did = generateDid();
    await lockIp();
    expect((await attempt(CODE_A1, { did, ip: IP })).status).toBe(429);
    expect(await bypassRow(did)).toBeNull();
  });

  it("89일째 신뢰 표시는 유효하고 91일째는 일반 did로 취급한다 (가짜 시계)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const did = generateDid();
    await lockIp(new Date(START.getTime() + 200 * DAY));
    const cookie = trust(did, START_DAY);

    vi.setSystemTime(new Date(START.getTime() + 89 * DAY));
    expect((await attempt(CODE_A1, { did: cookie, ip: IP })).status).toBe(200);

    vi.setSystemTime(new Date(START.getTime() + 91 * DAY));
    const res = await attempt(CODE_A1, { did: cookie, ip: IP });
    expect(res.status).toBe(429);
    expect(valueOf(setCookie(res, DID_COOKIE))).toBe(did); // 서명 없는 일반 did로 내려간다
  });

  it("발급일을 위조하면 서명이 맞지 않아 일반 did로 취급한다", async () => {
    const did = generateDid();
    await lockIp();
    const tag = trust(did, START_DAY).split(".")[2];
    for (const forged of [`${did}.${START_DAY + 80}.${tag}`, `${did}.${START_DAY + 1}.${tag}`, `${did}.${START_DAY}.${trust(generateDid(), START_DAY).split(".")[2]}`]) {
      expect((await attempt(CODE_A1, { did: forged, ip: IP })).status, forged).toBe(429);
    }
    expect(await bypassRow(did)).toBeNull();
  });

  it("신뢰 did를 다시 내려줄 때는 발급일을 유지하고, 새 기기는 오늘을 발급일로 받는다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const did = generateDid();
    const old = trust(did, START_DAY);

    vi.setSystemTime(new Date(START.getTime() + 30 * DAY));
    const again = await attempt(CODE_A1, { did: old, ip: IP });
    expect(again.status).toBe(200);
    expect(valueOf(setCookie(again, DID_COOKIE))).toBe(old); // 만료를 연장하지 않는다
    const fresh = await attempt(CODE_A1, { ip: IP });
    expect(parse(valueOf(setCookie(fresh, DID_COOKIE)))?.issuedDay).toBe(START_DAY + 30);
    // 실패 응답도 발급일을 유지한다
    const failed = await attempt(WRONG, { did: old, ip: IP });
    expect(valueOf(setCookie(failed, DID_COOKIE))).toBe(old);
  });

  it("같은 학생이 동시에 7번 로그인하면 서명된 did는 정확히 5개다", async () => {
    const results = await Promise.all(Array.from({ length: 7 }, () => attempt(CODE_A1, { ip: IP })));
    expect(results.map((r) => r.status)).toEqual(Array(7).fill(200));
    expect(results.filter(isSigned)).toHaveLength(5);
    expect((await issueRow(w.studentA1.id))?.failCount).toBe(7);
  });

  it("서명 없는 기존 did로 성공해도 발급 한도를 쓴다 (한도를 넘으면 서명 없이 그대로)", async () => {
    for (let i = 0; i < 5; i++) await attempt(CODE_A1, { ip: IP });
    const did = generateDid();
    const res = await attempt(CODE_A1, { did, ip: IP });
    expect(res.status).toBe(200);
    expect(valueOf(setCookie(res, DID_COOKIE))).toBe(did);
  });

  it("이미 신뢰 표시가 있는 did를 다시 내려줄 때는 발급 카운트가 늘지 않는다", async () => {
    const first = await attempt(CODE_A1, { ip: IP });
    const did = parse(valueOf(setCookie(first, DID_COOKIE)))!.did;
    expect((await issueRow(w.studentA1.id))?.failCount).toBe(1);
    for (let i = 0; i < 8; i++) {
      const res = await attempt(CODE_A1, { did: trust(did), ip: IP });
      expect(res.status).toBe(200);
      expect(valueOf(setCookie(res, DID_COOKIE))).toBe(trust(did));
    }
    expect((await issueRow(w.studentA1.id))?.failCount).toBe(1);
    for (let i = 0; i < 4; i++) expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(true);
    expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(false);
  });

  it("같은 학생이 새 기기 6번째로 로그인하면 did에 서명이 없고, 다른 학생은 영향이 없다", async () => {
    const signed: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await attempt(CODE_A1, { ip: IP });
      expect(res.status).toBe(200);
      signed.push(isSigned(res));
    }
    expect(signed).toEqual([true, true, true, true, true, false]);
    expect(isSigned(await attempt(CODE_A2, { ip: IP }))).toBe(true);
  });

  it("24시간이 지나면 면제 카운터가 풀린다 (가짜 시계)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const did = generateDid();
    await lockIp(new Date(START.getTime() + 3 * DAY));
    await burnBypass(did);
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(429);

    vi.setSystemTime(new Date(START.getTime() + DAY - 1000));
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(429);

    vi.setSystemTime(new Date(START.getTime() + DAY + 1000));
    expect((await attempt(CODE_A1, { did: trust(did), ip: IP })).status).toBe(200);
    expect((await bypassRow(did))?.failCount).toBe(1); // 새 창에서 다시 센다
  });

  it("발급 한도는 90일 창이다: 24시간 뒤에도 서명이 없고, 90일이 지나면 다시 발급된다 (가짜 시계)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    for (let i = 0; i < 5; i++) expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(true);
    expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(false);

    vi.setSystemTime(new Date(START.getTime() + DAY + 1000));
    expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(false);
    vi.setSystemTime(new Date(START.getTime() + 90 * DAY - 1000));
    expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(false);

    vi.setSystemTime(new Date(START.getTime() + 90 * DAY + 1000));
    expect(isSigned(await attempt(CODE_A1, { ip: IP }))).toBe(true);
    expect((await issueRow(w.studentA1.id))?.failCount).toBe(1);
  });
});
