import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { POST as loginRoute } from "@/app/api/auth/teacher/route";
import { POST as setupFinish } from "@/app/api/auth/teacher/setup/finish/route";
import { POST as setupStart } from "@/app/api/auth/teacher/setup/start/route";
import { POST as totpRoute } from "@/app/api/auth/teacher/totp/route";
import { db } from "@/lib/db";
import { seoulEpochDay } from "@/lib/time";
import { generateDid, signDid } from "@/modules/auth/device";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { LOCK_MS, TEACHER_TRUST_ISSUE_MAX, limitKey } from "@/modules/auth/rate-limit";
import { normalizeIp } from "@/modules/auth/request-info";
import { resetTeacher } from "@/modules/auth/teacher-accounts";
import { generateTeacherDeviceId, signTeacherDevice } from "@/modules/auth/teacher-device";
import { TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import {
  codeFor,
  createTeacher,
  deviceOf,
  errorCode,
  jsonRequest,
  newSecret,
  secretFromUri,
  sessionOf,
  setCookie,
  wrongCode,
  type RequestOptions,
} from "./teacher-fixtures";

// ADR 0017: 교사 신뢰 기기. 이메일 키가 잠겨도 같은 교사의 신뢰 기기는 로그인되고, 그 밖의 모든 경우는 이전과 같다.
vi.mock("@/modules/auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/password")>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const PASSWORD = "Correct-Horse-Battery-9";
const NEW_PASSWORD = "A-brand-new-password-77";
const IP = "203.0.113.41";
const EMAILS = { a: "td-a@example.test", b: "td-b@example.test", owner: "td-owner@example.test", fresh: "td-fresh@example.test" };
const MAX = 5;
const WRONG = "wrong-password-here";

let passwordHash: string;
let aSecret: string;
let bSecret: string;
let aId: string;
let bId: string;
let ownerId: string;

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
  vi.mocked(verifyPassword).mockClear();
  // 한 시험 안에서 TOTP 로그인을 여러 번 하므로 시계를 step 중간에 고정하고, 로그인마다 한 step씩 넘긴다(같은 step의 코드는 재사용 불가).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Math.floor(Date.now() / 30_000) * 30_000 + 10_000));
  aSecret = newSecret();
  bSecret = newSecret();
  aId = (await createTeacher({ email: EMAILS.a, passwordHash, role: "teacher", totpSecret: aSecret })).id;
  bId = (await createTeacher({ email: EMAILS.b, passwordHash, role: "teacher", totpSecret: bSecret })).id;
  ownerId = (await createTeacher({ email: EMAILS.owner, passwordHash, role: "owner", totpSecret: newSecret() })).id;
});
afterEach(() => vi.useRealTimers());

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
const login = (email: string, password: string, opts: RequestOptions = {}) =>
  call(loginRoute, "/api/auth/teacher", { body: { email, password }, ...opts });
/** trust: 본문의 trustDevice 값 (없으면 필드를 보내지 않는다 = 체크 안 함) */
type WithTrust = RequestOptions & { trust?: unknown };
const totp = (session: string, code: string, { trust, ...opts }: WithTrust = {}) =>
  call(totpRoute, "/api/auth/teacher/totp", { body: trust === undefined ? { code } : { code, trustDevice: trust }, session, ...opts });
const start = (session: string) => call(setupStart, "/api/auth/teacher/setup/start", { session });
const finish = (session: string, newPassword: string, code: string, { trust, ...opts }: WithTrust = {}) =>
  call(setupFinish, "/api/auth/teacher/setup/finish", {
    body: trust === undefined ? { newPassword, code } : { newPassword, code, trustDevice: trust },
    session,
    ...opts,
  });
/** Set-Cookie가 tdev를 지우는 형태인가 */
const clearsDevice = (res: Response) => {
  const line = setCookie(res, "__Host-classroom_tdev");
  return line !== undefined && line.startsWith("__Host-classroom_tdev=;") && line.split("; ").includes("Max-Age=0");
};
const me = (session: string) => {
  cookie.token = session;
  return adminMe();
};
const emailRow = (email: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:email", email) } });
const deviceKey = (teacherId: string, value: string) => limitKey("teacher:device", `${teacherId}:${value.split(".")[0]}`);
const deviceRow = (teacherId: string, value: string) => db.loginAttempt.findUnique({ where: { key: deviceKey(teacherId, value) } });
const issueRow = (teacherId: string) => db.loginAttempt.findUnique({ where: { key: limitKey("teacher:trust-issue", teacherId) } });
const trustCapRows = () =>
  db.auditLog.findMany({ where: { action: "teacher.login.trust_cap" }, select: { actorType: true, actorId: true, target: true, meta: true } });
const tally = (statuses: number[]) => statuses.reduce<Record<number, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});

/** 시계를 다음 TOTP step으로 넘긴다 (잠금 창 15분에 비해 아주 짧다) */
const nextStep = () => vi.setSystemTime(Date.now() + 30_000);
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** 비밀번호 + TOTP까지 정상 로그인. 신뢰 표시 쿠키(device)를 보내면 그 기기로 로그인한 것이고, trust는 "이 기기 기억" 체크 여부다(기본 체크). */
async function fullLogin(email: string, secret: string, device?: string, trust = true) {
  nextStep();
  const first = await login(email, PASSWORD, { device });
  expect(first.status).toBe(200);
  expect(deviceOf(first)).toBeUndefined(); // 비밀번호 단계만으로는 표시를 주지 않는다
  const second = await totp(sessionOf(first)!, codeFor(secret), { device, trust: trust ? true : undefined });
  expect(second.status).toBe(200);
  return { session: sessionOf(second)!, device: deviceOf(second), response: second };
}
/** 처음 보는 기기에서 정식 로그인해 신뢰 표시를 받는다 */
async function trustedDeviceOfA() {
  const { device } = await fullLogin(EMAILS.a, aSecret);
  expect(device).toBeDefined();
  return device!;
}
/** 처음 보는 기기(표시 없음)에서 틀린 비밀번호를 n번 보낸다 */
async function failFromUnseen(email: string, times = MAX) {
  for (let i = 0; i < times; i++) expect((await login(email, WRONG)).status).toBe(401);
}

describe("재현: 이메일 키 잠금 DoS (#34)", () => {
  it("처음 보는 기기에서 5번 틀려 이메일 키가 잠겨도 같은 교사의 신뢰 기기는 비밀번호+TOTP로 로그인된다", async () => {
    const device = await trustedDeviceOfA();
    await failFromUnseen(EMAILS.a);
    // 표시 없는 기기는 맞는 비밀번호도 429 (이전과 같다)
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(429);

    const { session } = await fullLogin(EMAILS.a, aSecret, device);
    expect((await me(session)).status).toBe(200);
    // 신뢰 기기의 성공은 이메일 키를 지우지 않는다 (TOTP 추측 횟수를 새로 채워 주지 않는다)
    expect(await emailRow(EMAILS.a)).toMatchObject({ failCount: MAX });
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(429);
  });

  it("신뢰 기기의 실패는 이메일 키를 세지 않는다 (처음 보는 기기는 영향 없음)", async () => {
    const device = await trustedDeviceOfA();
    for (let i = 0; i < MAX - 1; i++) expect((await login(EMAILS.a, WRONG, { device })).status).toBe(401);
    expect(await emailRow(EMAILS.a)).toBeNull();
    expect((await deviceRow(aId, device))?.failCount).toBe(MAX - 1);
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(200);
  });

  it("신뢰 기기 자기 키 5번 실패는 잠긴다: 맞는 비밀번호도 429 + Retry-After, 15분 뒤 풀리고, 이메일 키는 그대로다", async () => {
    const device = await trustedDeviceOfA();
    for (let i = 0; i < MAX; i++) expect((await login(EMAILS.a, WRONG, { device })).status).toBe(401);
    const locked = await login(EMAILS.a, PASSWORD, { device });
    expect(locked.status).toBe(429);
    expect(await errorCode(locked)).toBe("too_many_attempts");
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(locked.headers.get("retry-after"))).toBeLessThanOrEqual(LOCK_MS / 1000);
    expect(await emailRow(EMAILS.a)).toBeNull();
    // 같은 교사의 처음 보는 기기는 이 잠금과 무관하다
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(200);

    advance(LOCK_MS + 1000);
    expect((await login(EMAILS.a, PASSWORD, { device })).status).toBe(200);
  });

  it("신뢰 기기에서도 비밀번호 검증 전에 먼저 센다: 틀린 비밀번호 40개 동시 → 검증은 5번뿐", async () => {
    const device = await trustedDeviceOfA();
    vi.mocked(verifyPassword).mockClear();
    const statuses = (await Promise.all(Array.from({ length: 40 }, () => login(EMAILS.a, WRONG, { device })))).map((r) => r.status);
    expect(tally(statuses)).toEqual({ 401: MAX, 429: 40 - MAX });
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledTimes(MAX);
    expect(await emailRow(EMAILS.a)).toBeNull();
  });

  it("4번 틀린 뒤 맞는 비밀번호는 5번째 선차감에서 잠기므로 세션 없이 429이고 audit scope는 trusted-device다 (입력값 없음)", async () => {
    const device = await trustedDeviceOfA();
    for (let i = 0; i < MAX - 1; i++) await login(EMAILS.a, WRONG, { device });
    const res = await login(EMAILS.a, PASSWORD, { device });
    expect(res.status).toBe(429);
    expect(sessionOf(res)).toBeUndefined();
    await login(EMAILS.a, WRONG, { device }); // 이미 잠김: audit은 늘지 않는다
    const rows = await db.auditLog.findMany({ where: { action: "teacher.login.locked" } });
    expect(rows.map((r) => r.meta)).toEqual([{ scope: "trusted-device" }]);
    const dump = JSON.stringify(rows);
    for (const secret of [EMAILS.a, device, device.split(".")[0], WRONG, PASSWORD, aId]) expect(dump).not.toContain(secret);
  });

  it("IP 상한은 신뢰 기기에도 적용된다", async () => {
    const device = await trustedDeviceOfA();
    await db.loginAttempt.create({
      data: { key: limitKey("teacher:ip", normalizeIp(IP)), failCount: 200, windowStartedAt: new Date(), lockedUntil: new Date(Date.now() + LOCK_MS) },
    });
    expect((await login(EMAILS.a, PASSWORD, { device })).status).toBe(429);
    expect((await login(EMAILS.a, PASSWORD, { device, ip: "198.51.100.4" })).status).toBe(200);
  });

  it("신뢰 기기의 실패도 IP 키에 센다", async () => {
    const device = await trustedDeviceOfA();
    await login(EMAILS.a, WRONG, { device });
    expect((await db.loginAttempt.findUnique({ where: { key: limitKey("teacher:ip", normalizeIp(IP)) } }))?.failCount).toBe(1);
  });
});

describe("TOTP 단계", () => {
  it("신뢰 기기의 TOTP 실패는 기기 키에 합산되어 5회째에 잠기고 이메일 키는 세지 않는다", async () => {
    const device = await trustedDeviceOfA();
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD, { device }))!; // 1
    const results: number[] = [];
    for (let i = 0; i < MAX; i++) results.push((await totp(pending, wrongCode(aSecret), { device })).status); // 2..5, 그다음은 429
    expect(results).toEqual([401, 401, 401, 401, 429]);
    expect((await totp(pending, codeFor(aSecret), { device })).status).toBe(429);
    expect(await emailRow(EMAILS.a)).toBeNull();
    expect((await deviceRow(aId, device))?.failCount).toBeGreaterThanOrEqual(MAX);
  });

  it("비밀번호를 아는 공격자가 처음 보는 기기에서 TOTP를 추측하면 이메일 키가 막는다 (신뢰 기기가 있어도 한도는 그대로)", async () => {
    await trustedDeviceOfA(); // A에게 신뢰 기기가 있다
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD))!; // 표시 없음: 이메일 키 1
    expect((await emailRow(EMAILS.a))?.failCount).toBe(1);
    const results: number[] = [];
    for (let i = 0; i < MAX; i++) results.push((await totp(pending, wrongCode(aSecret))).status);
    expect(results).toEqual([401, 401, 401, 401, 429]); // 비밀번호 1 + 틀린 코드 4 = 5 → 잠금
    expect((await totp(pending, codeFor(aSecret))).status).toBe(429);
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(429);
  });

  it("TOTP 요청에서 판단하는 키는 그 요청의 표시다: 신뢰 기기로 시작해도 표시 없이 보낸 TOTP는 이메일 키로 센다", async () => {
    const device = await trustedDeviceOfA();
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD, { device }))!;
    expect(await emailRow(EMAILS.a)).toBeNull();
    expect((await totp(pending, wrongCode(aSecret))).status).toBe(401); // 표시 없음
    expect((await emailRow(EMAILS.a))?.failCount).toBe(1);
    expect((await deviceRow(aId, device))?.failCount).toBe(1); // 비밀번호 단계만
  });

  it("잠긴 이메일 키는 신뢰 기기의 TOTP 단계도 막지 않는다 (같은 교사 pending 세션)", async () => {
    const device = await trustedDeviceOfA();
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD, { device }))!;
    await failFromUnseen(EMAILS.a);
    expect((await totp(pending, codeFor(aSecret), { device })).status).toBe(200);
  });
});

describe("면제되지 않는 표시", () => {
  async function lockEmailA() {
    await failFromUnseen(EMAILS.a);
    expect((await login(EMAILS.a, PASSWORD)).status).toBe(429);
  }
  const expectStillLocked = async (device: string) => {
    const res = await login(EMAILS.a, PASSWORD, { device });
    expect(res.status).toBe(429);
    expect(sessionOf(res)).toBeUndefined();
  };
  const aEnrolledAt = async () => (await db.teacher.findUniqueOrThrow({ where: { id: aId } })).totpEnabledAt!;

  it("다른 교사 B의 신뢰 표시로는 A의 이메일 키 잠금을 피할 수 없다 (B는 자기 표시로 로그인된다)", async () => {
    const { device: deviceOfB } = await fullLogin(EMAILS.b, bSecret);
    await lockEmailA();
    await expectStillLocked(deviceOfB!);
    expect((await login(EMAILS.b, PASSWORD, { device: deviceOfB })).status).toBe(200);
    // B의 표시는 B의 기기 키로만 센다
    expect(await deviceRow(aId, deviceOfB!)).toBeNull();
  });

  it("위조된 표시(tag 변조·임의 문자열·교사 id 바꿔치기)는 면제되지 않는다", async () => {
    const device = await trustedDeviceOfA();
    const [tdid, id, day, tag] = device.split(".");
    await lockEmailA();
    const forged = [
      [tdid, id, day, tag.slice(0, -1) + (tag.endsWith("A") ? "B" : "A")].join("."),
      [tdid, id, day, "A".repeat(tag.length)].join("."),
      [tdid, bId, day, tag].join("."),
      [generateTeacherDeviceId(), id, day, tag].join("."),
      [tdid, id, String(Number(day) - 1), tag].join("."),
      tdid,
      "garbage",
    ];
    for (const value of forged) await expectStillLocked(value);
    // 정당한 표시는 그대로 통과한다
    expect((await login(EMAILS.a, PASSWORD, { device })).status).toBe(200);
  });

  it("학생의 신뢰 did(서명 포함)는 교사 면제가 아니다", async () => {
    const device = await trustedDeviceOfA();
    await lockEmailA();
    const studentValue = signDid(generateDid(), seoulEpochDay());
    await expectStillLocked(studentValue);
    const [did, day, tag] = studentValue.split(".");
    await expectStillLocked([did, aId, day, tag].join("."));
    // 교사의 표시를 학생 did 쿠키 이름으로 보내도 교사 로그인은 읽지 않는다
    cookie.token = undefined;
    const headers = new Headers(jsonRequest("/api/auth/teacher", { ip: IP }).headers);
    headers.set("cookie", `__Host-classroom_did=${device}`);
    const body = JSON.stringify({ email: EMAILS.a, password: PASSWORD });
    expect((await loginRoute(new Request("https://school.test/api/auth/teacher", { method: "POST", headers, body }))).status).toBe(429);
  });

  it("만료(발급 후 91일)·미래 발급일의 표시는 면제되지 않는다 (서명이 맞아도)", async () => {
    const enrolledAt = await aEnrolledAt();
    await lockEmailA();
    const today = seoulEpochDay();
    await expectStillLocked(signTeacherDevice(generateTeacherDeviceId(), aId, today - 91, enrolledAt));
    await expectStillLocked(signTeacherDevice(generateTeacherDeviceId(), aId, today + 1, enrolledAt));
    expect((await login(EMAILS.a, PASSWORD, { device: signTeacherDevice(generateTeacherDeviceId(), aId, today - 90, enrolledAt) })).status).toBe(200);
  });

  it("비활성 교사는 표시가 있어도 신뢰하지 않는다 (이메일 키로 센다)", async () => {
    const device = await trustedDeviceOfA();
    await db.teacher.update({ where: { id: aId }, data: { disabledAt: new Date() } });
    const res = await login(EMAILS.a, PASSWORD, { device });
    expect(res.status).toBe(401);
    expect((await emailRow(EMAILS.a))?.failCount).toBe(1);
    expect(await deviceRow(aId, device)).toBeNull();
  });

  it("없는 이메일에 아무 표시를 보내도 이메일 키로 센다 (계정 존재 여부가 드러나지 않는다)", async () => {
    const device = await trustedDeviceOfA();
    for (let i = 0; i < MAX; i++) expect((await login("td-nobody@example.test", WRONG, { device })).status).toBe(401);
    expect((await login("td-nobody@example.test", WRONG, { device })).status).toBe(429);
  });
});

describe("reset·복구 뒤", () => {
  it("reset 전에 받은 표시는 새로 설정을 마친 뒤에도 면제되지 않고, 새 표시는 면제된다. 발급 수 기록도 비운다", async () => {
    const oldDevice = await trustedDeviceOfA();
    expect(await issueRow(aId)).toMatchObject({ failCount: 1 });

    const issued = await resetTeacher(ownerId, aId, new Date());
    expect(await issueRow(aId)).toBeNull();
    // 재설정 중(TOTP 없음)에는 옛 표시를 신뢰하지 않는다: 이메일 키로 센다
    nextStep();
    const pending = await login(EMAILS.a, issued.tempPassword, { device: oldDevice });
    expect(await pending.json()).toEqual({ next: "setup" });
    expect((await emailRow(EMAILS.a))?.failCount).toBe(1);
    expect(await deviceRow(aId, oldDevice)).toBeNull();

    // 첫 로그인 설정을 마치면 정식 세션과 함께 새 표시를 받는다
    const session = sessionOf(pending)!;
    const secret = secretFromUri(((await (await start(session)).json()) as { otpauthUri: string }).otpauthUri);
    const done = await finish(session, NEW_PASSWORD, codeFor(secret), { device: oldDevice, trust: true });
    expect(done.status).toBe(200);
    const newDevice = deviceOf(done);
    expect(newDevice).toBeDefined();
    expect(newDevice).not.toBe(oldDevice);
    expect((await issueRow(aId))?.failCount).toBe(1);
    expect(await emailRow(EMAILS.a)).toBeNull();

    // 이메일 키를 잠가 보면: 옛 표시는 429, 새 표시는 로그인된다
    await failFromUnseen(EMAILS.a);
    const attempt = (device: string) => login(EMAILS.a, NEW_PASSWORD, { device });
    expect((await attempt(oldDevice)).status).toBe(429);
    nextStep();
    const viaNew = await attempt(newDevice!);
    expect(viaNew.status).toBe(200);
    expect((await totp(sessionOf(viaNew)!, codeFor(secret), { device: newDevice })).status).toBe(200);
  });
});

describe("발급", () => {
  it("TOTP 성공 응답에만 쿠키가 붙고 속성은 __Host-·HttpOnly·Secure·SameSite=Lax·Path=/·Max-Age 90일이다", async () => {
    nextStep();
    const first = await login(EMAILS.a, PASSWORD);
    expect(setCookie(first, "__Host-classroom_tdev")).toBeUndefined();
    const bad = await totp(sessionOf(first)!, wrongCode(aSecret));
    expect(setCookie(bad, "__Host-classroom_tdev")).toBeUndefined();
    const ok = await totp(sessionOf(first)!, codeFor(aSecret), { trust: true });
    const line = setCookie(ok, "__Host-classroom_tdev")!;
    expect(line.split("; ")).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${90 * 24 * 3600}`]));
    expect(line).not.toMatch(/Domain/i);
    // 값은 이 교사의 표시이고 이메일·교사 id 외의 개인정보가 없다
    const [tdid, id, day] = deviceOf(ok)!.split(".");
    expect([tdid.length, id, Number(day)]).toEqual([22, aId, seoulEpochDay()]);
    expect(deviceOf(ok)).not.toContain(EMAILS.a);
  });

  it("이미 유효한 표시로 로그인하면 같은 값을 다시 내려주고 발급 수는 세지 않는다 (만료 연장 없음)", async () => {
    const device = await trustedDeviceOfA();
    expect((await issueRow(aId))?.failCount).toBe(1);
    advance(24 * 3600_000); // 하루 뒤: 같은 값이면 발급일이 유지된 것이다
    const again = await fullLogin(EMAILS.a, aSecret, device);
    expect(again.device).toBe(device);
    expect((await issueRow(aId))?.failCount).toBe(1);
  });

  it("표시 없는 기기마다 새 표시가 발급되고 서로 다른 기기 키를 가진다", async () => {
    const one = await trustedDeviceOfA();
    const two = (await fullLogin(EMAILS.a, aSecret)).device!;
    expect(one.split(".")[0]).not.toBe(two.split(".")[0]);
    expect((await issueRow(aId))?.failCount).toBe(2);
    // 한 기기의 잠금은 다른 기기에 영향이 없다
    for (let i = 0; i < MAX; i++) await login(EMAILS.a, WRONG, { device: one });
    expect((await login(EMAILS.a, PASSWORD, { device: one })).status).toBe(429);
    expect((await login(EMAILS.a, PASSWORD, { device: two })).status).toBe(200);
  });

  it(`발급은 교사당 90일에 ${TEACHER_TRUST_ISSUE_MAX}개까지다: 한도를 넘으면 쿠키 없이 로그인만 성공한다`, async () => {
    const seed = (failCount: number) =>
      db.loginAttempt.upsert({
        where: { key: limitKey("teacher:trust-issue", aId) },
        create: { key: limitKey("teacher:trust-issue", aId), failCount, windowStartedAt: new Date() },
        update: { failCount, windowStartedAt: new Date() },
      });
    await seed(TEACHER_TRUST_ISSUE_MAX - 1);
    const last = (await fullLogin(EMAILS.a, aSecret)).device; // 10번째
    expect(last).toBeDefined();
    const tenth = await issueRow(aId);
    expect(tenth?.failCount).toBe(TEACHER_TRUST_ISSUE_MAX);
    // 상한에 닿은 시점(10번째 발급)부터 90일: 첫 발급 기준 창이 아니라 이 시점 기준으로 잠금이 걸린다 (ADR 0017)
    expect(tenth!.lockedUntil!.getTime() - Date.now()).toBe(90 * 24 * 3600_000);
    expect(await trustCapRows()).toEqual([]); // 10번째는 아직 발급되었으므로 audit 없음
    const over = await fullLogin(EMAILS.a, aSecret); // 11번째: 로그인은 성공, 표시는 없다
    expect(over.device).toBeUndefined();
    expect((await me(over.session)).status).toBe(200);
    expect((await issueRow(aId))?.failCount).toBe(TEACHER_TRUST_ISSUE_MAX + 1);
    // 처음 거부되는 순간에만 audit을 남긴다 (actor system, meta 없음, 대상은 교사 id)
    expect(await trustCapRows()).toEqual([{ actorType: "system", actorId: null, target: aId, meta: null }]);
    expect((await fullLogin(EMAILS.a, aSecret)).device).toBeUndefined(); // 12번째 거부: 더 쌓지 않는다
    expect(await trustCapRows()).toHaveLength(1);
    // 한도를 넘어도 이미 가진 표시는 계속 쓸 수 있고 발급 수를 올리지 않는다
    const again = await fullLogin(EMAILS.a, aSecret, last);
    expect(again.device).toBe(last);
    expect((await issueRow(aId))?.failCount).toBe(TEACHER_TRUST_ISSUE_MAX + 2);
    expect(await trustCapRows()).toHaveLength(1);
  });

  it("다른 교사의 발급 수는 서로 영향이 없다", async () => {
    await trustedDeviceOfA();
    expect(await issueRow(bId)).toBeNull();
    await fullLogin(EMAILS.b, bSecret);
    expect((await issueRow(bId))?.failCount).toBe(1);
    expect((await issueRow(aId))?.failCount).toBe(1);
  });

  it("첫 로그인 설정(finish) 성공 때도 신뢰 표시를 준다 (정식 세션과 같은 시점)", async () => {
    await createTeacher({
      email: EMAILS.fresh,
      passwordHash: await hashPassword("Tmp-Pass-Abcdefgh2"),
      role: "teacher",
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
    });
    const pending = sessionOf(await login(EMAILS.fresh, "Tmp-Pass-Abcdefgh2"))!;
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    const bad = await finish(pending, NEW_PASSWORD, wrongCode(secret));
    expect(deviceOf(bad)).toBeUndefined();
    const ok = await finish(pending, NEW_PASSWORD, codeFor(secret), { trust: true });
    expect(ok.status).toBe(200);
    const device = deviceOf(ok)!;
    expect(device.split(".")[1]).toBe((await db.teacher.findUniqueOrThrow({ where: { email: EMAILS.fresh } })).id);
    // 이 표시는 바로 이메일 키 잠금을 피한다
    await failFromUnseen(EMAILS.fresh);
    expect((await login(EMAILS.fresh, NEW_PASSWORD)).status).toBe(429);
    nextStep();
    expect((await login(EMAILS.fresh, NEW_PASSWORD, { device })).status).toBe(200);
  });
});

describe("이 기기 기억 체크박스 (trustDevice)", () => {
  it("체크하지 않으면 표시를 주지 않고 발급 수도 세지 않는다 (정식 로그인은 성공)", async () => {
    const res = await fullLogin(EMAILS.a, aSecret, undefined, false);
    expect(res.device).toBeUndefined();
    expect(setCookie(res.response, "__Host-classroom_tdev")).toBeUndefined();
    expect((await me(res.session)).status).toBe(200);
    expect(await issueRow(aId)).toBeNull();
  });

  it("체크하면 발급하고 발급 수를 센다 (false를 명시해도 체크 안 함)", async () => {
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD))!;
    const off = await totp(pending, codeFor(aSecret), { trust: false });
    expect(off.status).toBe(200);
    expect(setCookie(off, "__Host-classroom_tdev")).toBeUndefined();
    expect(await issueRow(aId)).toBeNull();
    const on = await fullLogin(EMAILS.a, aSecret);
    expect(on.device).toBeDefined();
    expect((await issueRow(aId))?.failCount).toBe(1);
  });

  it("체크하지 않으면 같은 교사의 표시를 지운다: 삭제 Set-Cookie, 발급 수 그대로", async () => {
    const device = await trustedDeviceOfA();
    const res = await fullLogin(EMAILS.a, aSecret, device, false);
    expect(clearsDevice(res.response)).toBe(true);
    expect(deviceOf(res.response)).toBe("");
    expect((await issueRow(aId))?.failCount).toBe(1);
  });

  it("체크하지 않아도 잠금 판정은 그대로다: 이메일 키가 잠겨도 신뢰 기기는 로그인된다", async () => {
    const device = await trustedDeviceOfA();
    await failFromUnseen(EMAILS.a);
    const res = await fullLogin(EMAILS.a, aSecret, device, false);
    expect((await me(res.session)).status).toBe(200);
    expect(clearsDevice(res.response)).toBe(true);
  });

  it("체크하지 않으면 다른 교사의 표시는 건드리지 않는다 (Set-Cookie 없음)", async () => {
    const { device: deviceOfB } = await fullLogin(EMAILS.b, bSecret);
    const res = await fullLogin(EMAILS.a, aSecret, deviceOfB, false);
    expect(setCookie(res.response, "__Host-classroom_tdev")).toBeUndefined();
    expect((await issueRow(aId))).toBeNull();
  });

  it("체크하면 다른 교사의 표시를 덮어쓴다", async () => {
    const { device: deviceOfB } = await fullLogin(EMAILS.b, bSecret);
    const res = await fullLogin(EMAILS.a, aSecret, deviceOfB, true);
    expect(res.device).toBeDefined();
    expect(res.device!.split(".")[1]).toBe(aId);
    expect(res.device).not.toBe(deviceOfB);
  });

  it("체크하지 않으면 같은 교사를 가리키는 낡은 표시(유효하지 않아도)도 지운다", async () => {
    const stale = signTeacherDevice(generateTeacherDeviceId(), aId, seoulEpochDay() - 200, new Date(0));
    const res = await fullLogin(EMAILS.a, aSecret, stale, false);
    expect(clearsDevice(res.response)).toBe(true);
  });

  it("trustDevice가 불리언이 아니면 400이고 시도 횟수도 세지 않으며, 같은 pending 세션으로 다시 보낼 수 있다", async () => {
    nextStep();
    const pending = sessionOf(await login(EMAILS.a, PASSWORD))!;
    const countBefore = (await emailRow(EMAILS.a))?.failCount;
    for (const trust of ["true", 1, 0, null, {}, []]) {
      const res = await totp(pending, codeFor(aSecret), { trust });
      expect(res.status, JSON.stringify(trust)).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect((await emailRow(EMAILS.a))?.failCount).toBe(countBefore);
    expect(await db.session.count({ where: { teacherId: aId, mfaPending: false } })).toBe(0);
    expect((await totp(pending, codeFor(aSecret), { trust: true })).status).toBe(200);
  });

  it("첫 로그인 설정(finish)도 같다: 불리언이 아니면 400, 체크 안 함이면 표시·발급 수 없음, 같은 교사의 낡은 표시는 삭제", async () => {
    await createTeacher({
      email: EMAILS.fresh,
      passwordHash: await hashPassword("Tmp-Pass-Abcdefgh2"),
      role: "teacher",
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
    });
    const freshId = (await db.teacher.findUniqueOrThrow({ where: { email: EMAILS.fresh } })).id;
    const pending = sessionOf(await login(EMAILS.fresh, "Tmp-Pass-Abcdefgh2"))!;
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    for (const trust of ["true", 1, null]) {
      const res = await finish(pending, NEW_PASSWORD, codeFor(secret), { trust });
      expect(res.status, JSON.stringify(trust)).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    const stale = signTeacherDevice(generateTeacherDeviceId(), freshId, seoulEpochDay() - 200, new Date(0));
    const ok = await finish(pending, NEW_PASSWORD, codeFor(secret), { device: stale });
    expect(ok.status).toBe(200);
    expect(clearsDevice(ok)).toBe(true);
    expect(await issueRow(freshId)).toBeNull();
    expect((await me(sessionOf(ok)!)).status).toBe(200);
  });

  it("finish에서 체크 안 함 + 다른 교사의 표시는 건드리지 않는다", async () => {
    const { device: deviceOfB } = await fullLogin(EMAILS.b, bSecret);
    await createTeacher({
      email: EMAILS.fresh,
      passwordHash: await hashPassword("Tmp-Pass-Abcdefgh2"),
      role: "teacher",
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
    });
    const pending = sessionOf(await login(EMAILS.fresh, "Tmp-Pass-Abcdefgh2"))!;
    const secret = secretFromUri(((await (await start(pending)).json()) as { otpauthUri: string }).otpauthUri);
    const ok = await finish(pending, NEW_PASSWORD, codeFor(secret), { device: deviceOfB });
    expect(ok.status).toBe(200);
    expect(setCookie(ok, "__Host-classroom_tdev")).toBeUndefined();
  });
});

describe("저장", () => {
  it("rate limit 행의 키는 해시라서 이메일·교사 id·기기 식별자 원문이 없다", async () => {
    const device = await trustedDeviceOfA();
    await login(EMAILS.a, WRONG, { device });
    await login(EMAILS.a, WRONG);
    const keys = (await db.loginAttempt.findMany()).map((r) => r.key);
    expect(keys.length).toBeGreaterThanOrEqual(4); // 이메일 · 기기 · 발급 수 · IP
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      for (const raw of [aId, device.split(".")[0], EMAILS.a]) expect(key).not.toContain(raw);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("DB에 신뢰 표시 값은 저장되지 않는다", async () => {
    const device = await trustedDeviceOfA();
    const tag = device.split(".")[3];
    const dump = JSON.stringify({ attempts: await db.loginAttempt.findMany(), audit: await db.auditLog.findMany(), teachers: await db.teacher.findMany() });
    expect(dump).not.toContain(tag);
    expect(dump).not.toContain(device.split(".")[0]);
  });
});
