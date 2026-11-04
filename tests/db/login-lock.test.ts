import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as lockGet } from "@/app/api/admin/courses/[courseId]/login-lock/route";
import { POST as lockRelease } from "@/app/api/admin/courses/[courseId]/login-lock/release/route";
import { db } from "@/lib/db";
import { DEVICE_RULE, IP_MAX_FAILURES, IP_RULE, LOCK_MS, UNLOCK_MAX, UNLOCK_WINDOW_MS, limitKey, limitTarget, recordFailure } from "@/modules/auth/rate-limit";
import { normalizeIp } from "@/modules/auth/request-info";
import { createSession } from "@/modules/auth/session";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { json, routeCaller, type RouteHandler } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeTeacher } from "./support/builders";
import { expectOtherTeacherForbidden } from "./support/isolation";
import { resetRows } from "./support/reset";

// ADR 0016: 교사가 자기 접속 IP의 학생 로그인 IP 잠금을 확인·해제한다. 기기 잠금과 다른 IP는 건드리지 않는다.

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const MY_IP = "203.0.113.10";
const OTHER_IP = "203.0.113.20";

const callRoute = routeCaller((token) => (cookie.token = token));
const lockPath = (courseId: string) => `/api/admin/courses/${courseId}/login-lock`;
async function call(handler: RouteHandler, method: "GET" | "POST", courseId: string, opts: { as?: string; ip?: string | null; origin?: string; headers?: Record<string, string> } = {}) {
  const ip = opts.ip === undefined ? MY_IP : opts.ip;
  const suffix = handler === lockRelease ? "/release" : "";
  return callRoute(handler, method, `${lockPath(courseId)}${suffix}`, {
    as: opts.as,
    origin: opts.origin,
    ip: ip ?? undefined,
    headers: opts.headers,
    params: { courseId },
    empty: method === "POST", // 브라우저의 postEmpty와 같다: 본문도 Content-Type도 없다
  });
}

let tA: { id: string };
let tB: { id: string };
let courseA: { id: string };
let courseB: { id: string };
let sA: string;
let sB: string;

const ipKey = (ip: string) => limitKey("student:ip", normalizeIp(ip));
const lockRow = (key: string, at = new Date(), count = IP_MAX_FAILURES) =>
  db.loginAttempt.create({ data: { key, failCount: count, windowStartedAt: at, lockedUntil: new Date(at.getTime() + LOCK_MS) } });

beforeAll(() => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetRows();
  cookie.token = undefined;
  tA = await makeTeacher({ role: "owner" });
  tB = await makeTeacher({ role: "teacher" });
  const year = await makeSchoolYear();
  courseA = await makeCourse({ teacher: tA, year, classNo: 1 });
  courseB = await makeCourse({ teacher: tB, year, classNo: 2 });
  sA = (await createSession({ teacherId: tA.id, mfaPending: false })).token;
  sB = (await createSession({ teacherId: tB.id, mfaPending: false })).token;
});

describe("GET login-lock (현재 상태)", () => {
  it("잠기지 않았으면 locked=false", async () => {
    const res = await call(lockGet, "GET", courseA.id, { as: sA });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ip: { locked: false, retryAfterSeconds: null } });
  });

  it("교사 자신의 접속 IP가 잠겨 있으면 남은 시간을 돌려주고, 다른 IP의 잠금은 보이지 않는다", async () => {
    await lockRow(ipKey(OTHER_IP));
    expect((await json<{ ip: { locked: boolean } }>(await call(lockGet, "GET", courseA.id, { as: sA }))).ip.locked).toBe(false);
    await lockRow(ipKey(MY_IP));
    const body = await json<{ ip: { locked: boolean; retryAfterSeconds: number } }>(await call(lockGet, "GET", courseA.id, { as: sA }));
    expect(body.ip.locked).toBe(true);
    expect(body.ip.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.ip.retryAfterSeconds).toBeLessThanOrEqual(LOCK_MS / 1000);
  });

  it("IPv6는 /64로 묶어 로그인과 같은 키를 쓴다", async () => {
    await lockRow(ipKey("2001:db8:1:2:aaaa::1"));
    const res = await call(lockGet, "GET", courseA.id, { as: sA, ip: "2001:db8:1:2:bbbb::9" });
    expect((await json<{ ip: { locked: boolean } }>(res)).ip.locked).toBe(true);
  });

  it("기기 키 행은 상태 조회에 나타나지 않는다", async () => {
    await lockRow(limitKey("student:did", "BBBBBBBBBBBBBBBBBBBBBB"), new Date(), DEVICE_RULE.max);
    expect((await json<{ ip: { locked: boolean } }>(await call(lockGet, "GET", courseA.id, { as: sA }))).ip.locked).toBe(false);
  });
});

describe("권한", () => {
  it("무세션 401, 남의 강좌 403(GET·POST 모두), 형식이 틀린 강좌 id·mfa_pending 세션 403", async () => {
    const pending = (await createSession({ teacherId: tA.id, mfaPending: true })).token;
    for (const [handler, method] of [
      [lockGet, "GET"],
      [lockRelease, "POST"],
    ] as const) {
      expect((await call(handler, method, courseA.id)).status).toBe(401);
      expect((await call(handler, method, "not-a-uuid", { as: sA })).status).toBe(403);
      expect((await call(handler, method, courseA.id, { as: pending })).status).toBe(403);
    }
    // 교사 B가 교사 A의 강좌로 연 요청은 403이고, 잠금을 풀지 않으며 B의 기록도 남기지 않는다(DB 전체 스냅샷이 같다)
    await lockRow(ipKey(MY_IP));
    const params = { courseId: courseA.id };
    await expectOtherTeacherForbidden(
      [
        { name: "잠금 상태 조회", handler: lockGet, method: "GET", path: lockPath(courseA.id), params },
        { name: "잠금 해제", handler: lockRelease, method: "POST", path: `${lockPath(courseA.id)}/release`, params, empty: true },
      ],
      { call: (handler, method, path, opts) => callRoute(handler, method, path, { ip: MY_IP, ...opts }), session: sB, teacherId: tB.id, ownerSession: sA },
    );
  });

  it("owner가 아닌 teacher도 자기 강좌에서는 쓸 수 있다", async () => {
    expect((await call(lockGet, "GET", courseB.id, { as: sB })).status).toBe(200);
  });

  it("해제 POST는 같은 사이트 요청만 받는다", async () => {
    await lockRow(ipKey(MY_IP));
    const res = await call(lockRelease, "POST", courseA.id, { as: sA, origin: "https://evil.test" });
    expect(res.status).toBe(403);
    expect(await db.loginAttempt.count({ where: { key: ipKey(MY_IP) } })).toBe(1);
  });
});

describe("POST login-lock/release", () => {
  it("잠긴 내 IP 행만 지우고 audit(student.login.unlock, 강좌·교사, IP 없음)를 남긴다", async () => {
    await lockRow(ipKey(MY_IP));
    await lockRow(ipKey(OTHER_IP)); // 다른 네트워크
    const deviceKey = limitKey("student:did", "AAAAAAAAAAAAAAAAAAAAAA");
    await lockRow(deviceKey, new Date(), 5); // 기기 잠금
    const bypassKey = limitKey("student:trusted-bypass", "AAAAAAAAAAAAAAAAAAAAAA");
    await lockRow(bypassKey, new Date(), 11);

    const res = await call(lockRelease, "POST", courseA.id, { as: sA });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ released: true });
    expect(res.headers.get("cache-control")).toBe("no-store");

    expect(await db.loginAttempt.count({ where: { key: ipKey(MY_IP) } })).toBe(0);
    expect(await db.loginAttempt.count({ where: { key: { in: [ipKey(OTHER_IP), deviceKey, bypassKey] } } })).toBe(3);

    const logs = await db.auditLog.findMany({ where: { action: "student.login.unlock" } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ actorType: "teacher", actorId: tA.id, courseId: courseA.id, meta: { scope: "ip" } });
    expect(JSON.stringify(logs[0])).not.toContain(MY_IP);
    expect(JSON.stringify(logs[0])).not.toContain(ipKey(MY_IP));
  });

  it("잠기지 않은 IP는 카운트를 건드리지 않고 released=false, audit도 없다", async () => {
    const [failure] = await recordFailure([limitTarget("student:ip", MY_IP, IP_RULE, "ip")], new Date());
    expect(failure.failCount).toBe(1);
    const res = await call(lockRelease, "POST", courseA.id, { as: sA });
    expect(await json(res)).toEqual({ released: false });
    expect((await db.loginAttempt.findUniqueOrThrow({ where: { key: ipKey(MY_IP) } })).failCount).toBe(1);
    expect(await db.auditLog.count({ where: { action: "student.login.unlock" } })).toBe(0);
  });

  it("이미 끝난 잠금은 풀지 않는다(released=false)", async () => {
    const past = new Date(Date.now() - 2 * LOCK_MS);
    await lockRow(ipKey(MY_IP), past);
    expect(await json(await call(lockRelease, "POST", courseA.id, { as: sA }))).toEqual({ released: false });
  });

  it("풀고 나면 상태가 풀림으로 바뀌고 두 번째 해제는 released=false", async () => {
    await lockRow(ipKey(MY_IP));
    await call(lockRelease, "POST", courseA.id, { as: sA });
    expect((await json<{ ip: { locked: boolean } }>(await call(lockGet, "GET", courseA.id, { as: sA }))).ip.locked).toBe(false);
    expect(await json(await call(lockRelease, "POST", courseA.id, { as: sA }))).toEqual({ released: false });
    expect(await db.auditLog.count({ where: { action: "student.login.unlock" } })).toBe(1);
  });

  it("IP 단위 잠금이라 다른 교사의 강좌 화면에서 풀어도 같은 IP의 잠금이 풀린다", async () => {
    await lockRow(ipKey(MY_IP));
    expect(await json(await call(lockRelease, "POST", courseB.id, { as: sB }))).toEqual({ released: true });
  });

  it("접속 IP를 알 수 없으면 공용 unknown 키를 풀지 않는다(409)", async () => {
    await lockRow(ipKey("unknown"));
    for (const [handler, method] of [
      [lockGet, "GET"],
      [lockRelease, "POST"],
    ] as const) {
      const res = await call(handler, method, courseA.id, { as: sA, ip: null });
      expect(res.status).toBe(409);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe("ip_unknown");
    }
    expect(await db.loginAttempt.count({ where: { key: ipKey("unknown") } })).toBe(1);
  });

  it("XFF 없이 x-e2e-client-ip만 보내도 접속 IP로 쓰지 않는다(시험 전용 헤더는 프록시만 해석한다)", async () => {
    await lockRow(ipKey("198.18.0.9"));
    const headers = { "x-e2e-client-ip": "198.18.0.9" };
    for (const [handler, method] of [
      [lockGet, "GET"],
      [lockRelease, "POST"],
    ] as const) {
      const res = await call(handler, method, courseA.id, { as: sA, ip: null, headers });
      expect(res.status).toBe(409);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe("ip_unknown");
    }
    expect(await db.loginAttempt.count({ where: { key: ipKey("198.18.0.9") } })).toBe(1);
  });
});

describe("교사별 해제 상한 (ADR 0016)", () => {
  const release = async (as: string, courseId: string) => call(lockRelease, "POST", courseId, { as });

  it(`교사 한 명은 1시간에 ${UNLOCK_MAX}번까지 풀 수 있고, 그다음은 429와 Retry-After이며 잠금은 그대로다`, async () => {
    for (let i = 0; i < UNLOCK_MAX; i++) {
      await lockRow(ipKey(MY_IP));
      expect(await json(await release(sA, courseA.id))).toEqual({ released: true });
    }
    await lockRow(ipKey(MY_IP));
    const denied = await release(sA, courseA.id);
    expect(denied.status).toBe(429);
    expect((await json<{ error: { code: string } }>(denied)).error.code).toBe("too_many_unlocks");
    const retryAfter = Number(denied.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(UNLOCK_WINDOW_MS / 1000);
    expect(await db.loginAttempt.count({ where: { key: ipKey(MY_IP) } })).toBe(1); // 풀리지 않았다
    expect(await db.auditLog.count({ where: { action: "student.login.unlock", actorId: tA.id } })).toBe(UNLOCK_MAX);
    // 막힌 뒤에도 계속 429
    expect((await release(sA, courseA.id)).status).toBe(429);
  });

  it("다른 교사의 상한은 독립이다(A가 막혀도 B는 푼다)", async () => {
    for (let i = 0; i < UNLOCK_MAX; i++) {
      await lockRow(ipKey(MY_IP));
      await release(sA, courseA.id);
    }
    await lockRow(ipKey(MY_IP));
    expect((await release(sA, courseA.id)).status).toBe(429);
    expect(await json(await release(sB, courseB.id))).toEqual({ released: true });
  });

  it("잠기지 않은 IP를 푸는 시도는 상한에 세지 않는다", async () => {
    for (let i = 0; i < UNLOCK_MAX + 3; i++) expect(await json(await release(sA, courseA.id))).toEqual({ released: false });
    await lockRow(ipKey(MY_IP));
    expect(await json(await release(sA, courseA.id))).toEqual({ released: true });
  });

  it("창이 지나면 다시 풀 수 있다", async () => {
    const hourAgo = new Date(Date.now() - 2 * UNLOCK_WINDOW_MS);
    await db.loginAttempt.create({
      data: { key: limitKey("teacher:unlock", tA.id), failCount: UNLOCK_MAX + 5, windowStartedAt: hourAgo, lockedUntil: new Date(hourAgo.getTime() + UNLOCK_WINDOW_MS) },
    });
    await lockRow(ipKey(MY_IP));
    expect(await json(await release(sA, courseA.id))).toEqual({ released: true });
  });
});
