import { randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { seoulEpochDay } from "@/lib/time";
import { record } from "@/modules/audit";
import {
  DEVICE_RULE,
  IP_RULE,
  TEACHER_TRUST_ISSUE_MAX,
  TEACHER_TRUST_ISSUE_RULE,
  checkLocked,
  clearDevice,
  limitTarget,
  recordFailure,
  type LimitTarget,
} from "./rate-limit";
import { hashPassword, verifyPassword } from "./password";
import { createSession, promoteMfaSession, revokeSession, type CreatedSession } from "./session";
import {
  claimedTeacherId,
  generateTeacherDeviceId,
  parseTeacherDevice,
  signTeacherDevice,
  type DeviceCookieAction,
  type TeacherDeviceMark,
} from "./teacher-device";
import { claimTotpStep, isWellFormedTotpCode, verifyTotpCode } from "./totp";
import { decryptSecret } from "./totp-secret";

// 교사 로그인의 본체 (ADR 0012 재사용, ADR 0014). HTTP 처리(Origin·본문·쿠키)는 app/api/auth/teacher/**가 맡는다.
// 흐름: 비밀번호(auth/teacher) → mfa_pending 세션 → TOTP(auth/teacher/totp) 또는 첫 로그인 설정(setup/finish) → 정식 세션.
// 잠금은 이메일 키 5회/15분 + IP 상한이며, 비밀번호 실패와 TOTP 실패를 합산한다.
// 정식 로그인을 마친 기기에 준 교사 전용 신뢰 표시(teacher-device.ts, ADR 0017)가 유효하면 이메일 키 대신 교사+기기 키가 같은 자리를 맡는다:
// 이메일만 아는 사람이 이메일 키를 잠가도 그 교사의 신뢰 기기는 로그인된다. 표시가 없거나 무효인 기기는 아래 규칙을 그대로 따른다.
// 비밀번호·TOTP·finish는 검증 전에 시도 키(이메일 키, 신뢰 기기면 기기 키)를 먼저 올린다(선차감). "확인 → 검증 → 실패 기록" 순서면 동시 요청이 한도를 넘어 검증된다.
// IP 키는 실패했을 때만 센다. 비밀번호 단계 성공은 올려 둔 카운트를 지우지 않는다: 지우면 비밀번호를 아는 사람이 TOTP를 무제한 추측할 수 있다.
// 정식 세션을 받은 뒤(TOTP 또는 finish 성공)에만 그 시도 키의 기록을 지운다. 신뢰 기기의 성공은 이메일 키를 지우지 않는다(ADR 0017).

export const EMAIL_RULE = DEVICE_RULE; // 5회 / 15분 / 잠금 15분

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export type TrustedDevice = { teacherId: string; tdid: string };

/**
 * 한 시도를 세는 키. attempt는 처음 보는 기기면 이메일 키, 신뢰 기기면 교사+기기 키(이메일 키는 확인도 선차감도 하지 않는다)이고,
 * IP 키는 어느 쪽이든 확인하며 실패만 센다. 두 값은 `all`로 함께 확인한다.
 */
export function teacherLimitTargets(
  email: string,
  ip: string,
  device?: TrustedDevice,
): { attempt: LimitTarget; ip: LimitTarget; all: LimitTarget[] } {
  const attempt = device
    ? limitTarget("teacher:device", `${device.teacherId}:${device.tdid}`, DEVICE_RULE, "trusted-device")
    : limitTarget("teacher:email", email, EMAIL_RULE, "email");
  const ipTarget = limitTarget("teacher:ip", ip, IP_RULE, "ip");
  return { attempt, ip: ipTarget, all: [attempt, ipTarget] };
}

/**
 * 요청에 실려 온 신뢰 표시가 이 교사의 것으로 유효한가. 유효하면 기기 식별자를 돌려준다.
 * 비활성이거나 첫 로그인 설정을 마치지 않은 교사, TOTP 등록 시각이 없는 교사에게는 표시가 있어도 신뢰하지 않는다.
 */
export function trustedDeviceOf(
  teacher:
    | { id: string; mustChangePassword: boolean; totpSecretEnc: string | null; totpEnabledAt: Date | null; disabledAt: Date | null }
    | null
    | undefined,
  cookie: string | undefined,
  at: Date,
): TeacherDeviceMark | undefined {
  if (!teacher || teacher.disabledAt || needsSetup(teacher) || !teacher.totpEnabledAt) return undefined;
  return parseTeacherDevice(cookie, { teacherId: teacher.id, enrolledAt: teacher.totpEnabledAt }, seoulEpochDay(at));
}

/**
 * 정식 세션을 받는 트랜잭션 안에서 응답의 신뢰 표시 쿠키를 정한다(ADR 0017). "이 기기 기억"을 켰으면(trust) 표시를 발급하거나 다시 내려준다.
 * 켜지 않았으면 발급도 발급 수 계산도 하지 않고, 이 브라우저의 쿠키가 같은 교사를 가리킬 때만 지운다(다른 교사의 표시는 건드리지 않는다).
 */
export async function decideDeviceCookie(
  tx: Prisma.TransactionClient,
  teacher: { id: string; enrolledAt: Date },
  request: { trust: boolean; mark: TeacherDeviceMark | undefined; cookie: string | undefined },
  at: Date,
): Promise<DeviceCookieAction> {
  if (!request.trust) return claimedTeacherId(request.cookie) === teacher.id ? { kind: "clear" } : { kind: "none" };
  const value = await issueDeviceMark(tx, teacher, request.mark, at);
  return value ? { kind: "set", value } : { kind: "none" };
}

/**
 * 신뢰 표시 쿠키 값을 정한다. 줄 수 없으면 null(로그인은 성공한다).
 * 이미 유효한 표시가 있으면 발급일을 유지한 같은 값을 돌려주고 발급 수는 세지 않는다(만료 연장 없음).
 * 없으면 TEACHER_TRUST_ISSUE_MAX개까지 새 기기 식별자로 발급한다(센 뒤 한도와 비교하므로 동시 로그인에도 넘지 않는다).
 * 첫 발급부터 센 창 안에서 상한에 닿으면 그 시점부터 90일 동안 새로 주지 않고, 처음 거부될 때 audit(teacher.login.trust_cap)에 남긴다.
 */
export async function issueDeviceMark(
  tx: Prisma.TransactionClient,
  teacher: { id: string; enrolledAt: Date },
  existing: TeacherDeviceMark | undefined,
  at: Date,
): Promise<string | null> {
  if (existing) return signTeacherDevice(existing.tdid, teacher.id, existing.issuedDay, teacher.enrolledAt);
  const [issued] = await recordFailure([limitTarget("teacher:trust-issue", teacher.id, TEACHER_TRUST_ISSUE_RULE, "trust-issue")], at, tx);
  if (issued.failCount > TEACHER_TRUST_ISSUE_MAX) {
    // 발급이 처음 거부되는 순간만 남긴다(동시 로그인에도 센 값이 모두 달라 한 번뿐). 입력값 없이 어느 교사인지만 적는다.
    if (issued.failCount === TEACHER_TRUST_ISSUE_MAX + 1) {
      await record({ actorType: "system", actorId: null, action: "teacher.login.trust_cap", target: teacher.id }, tx);
    }
    return null;
  }
  return signTeacherDevice(generateTeacherDeviceId(), teacher.id, seoulEpochDay(at), teacher.enrolledAt);
}

/** 정식 세션을 받기 전에 첫 로그인 설정(비밀번호 변경 + TOTP 등록)을 마쳐야 하는 교사인가 */
export function needsSetup(teacher: { mustChangePassword: boolean; totpSecretEnc: string | null; totpEnabledAt: Date | null }): boolean {
  return teacher.mustChangePassword || !teacher.totpSecretEnc || !teacher.totpEnabledAt;
}

/**
 * 임시 비밀번호의 유효기간(발급 후 7일)이 지났는가.
 * 절대 규칙 3(access.isOpen)의 대상이 아니다: 수업 시간대 검사가 아니라 계정 비밀번호의 만료 시각 비교다.
 */
export function isTempPasswordExpired(
  teacher: { mustChangePassword: boolean; tempPasswordExpiresAt: Date | null },
  at: Date,
): boolean {
  return teacher.mustChangePassword && teacher.tempPasswordExpiresAt !== null && teacher.tempPasswordExpiresAt <= at;
}

/** 잠금이 걸리는 순간만 audit에 남기고 입력값은 싣지 않는다. */
async function auditNewLocks(failures: { scope: string; newlyLocked: boolean }[]): Promise<void> {
  for (const failure of failures) {
    if (!failure.newlyLocked) continue;
    await record({ actorType: "system", actorId: null, action: "teacher.login.locked", meta: { scope: failure.scope } });
  }
}

/** 실패 1회를 주어진 키에 센다. */
async function recordTeacherFailure(targets: LimitTarget[], at: Date): Promise<void> {
  await auditNewLocks(await recordFailure(targets, at));
}

export type AttemptCharge =
  | { allowed: true; attempt: { scope: string; newlyLocked: boolean } }
  | { allowed: false; retryAfterSeconds: number };

/**
 * 비밀번호·TOTP·finish 검증 직전의 선차감: 시도 키(이메일 키 또는 신뢰 기기 키)를 먼저 올린다(한 문장 upsert라 동시 요청도 서로 다른 값을 받는다).
 * 올린 값이 한도(max)를 넘으면 검증하지 않고 거부한다. 따라서 한 창에서 검증은 최대 max번뿐이다.
 * 검증까지 가지 않는 요청(형식 오류, 정책 위반 등)은 이 함수를 부르지 않는다.
 */
export async function chargeAttempt(targets: { attempt: LimitTarget }, at: Date): Promise<AttemptCharge> {
  const [charged] = await recordFailure([targets.attempt], at);
  if (charged.failCount > targets.attempt.max) {
    const lock = await checkLocked([targets.attempt], at);
    return { allowed: false, retryAfterSeconds: lock?.retryAfterSeconds ?? Math.ceil(targets.attempt.lockMs / 1000) };
  }
  return { allowed: true, attempt: charged };
}

/** 선차감한 시도가 실패로 끝났다: 시도 키는 이미 셌으므로 IP 키만 세고, 이번 선차감으로 잠겼다면 audit에 남긴다. */
export async function settleFailedCharge(
  targets: { ip: LimitTarget },
  charge: Extract<AttemptCharge, { allowed: true }>,
  at: Date,
): Promise<void> {
  await auditNewLocks([charge.attempt]);
  await recordTeacherFailure([targets.ip], at);
}

/** 정식 로그인에 성공한 시도 키(이메일 키 또는 신뢰 기기 키)의 실패 기록을 지운다(커밋 뒤). 지우기에 실패해도 로그인은 끝났으므로 로그만 남긴다. */
export async function clearTeacherFailures(attempt: LimitTarget): Promise<void> {
  await clearDevice(attempt.key).catch((error: unknown) => console.error(error));
}

export type LockedTeacherRow = {
  totpSecretEnc: string | null;
  totpPendingSecretEnc: string | null;
  mustChangePassword: boolean;
  disabledAt: Date | null;
};

/**
 * 정식 세션 승격 트랜잭션의 첫 단계: 교사 행을 FOR NO KEY UPDATE로 잡고 현재 값을 읽는다.
 * reset·disable은 같은 행을 UPDATE하므로 이 트랜잭션이 끝날 때까지 기다린다. 그래서 아직 커밋되지 않은 새 세션이
 * 그들의 세션 폐기에서 빠지는 일이 없고, 호출한 쪽은 검증 이후 바뀐 값(비밀·비활성)을 다시 확인할 수 있다.
 */
export async function lockTeacherRow(tx: Prisma.TransactionClient, teacherId: string): Promise<LockedTeacherRow | null> {
  const rows = await tx.$queryRaw<
    { totp_secret_enc: string | null; totp_pending_secret_enc: string | null; must_change_password: boolean; disabled_at: Date | null }[]
  >`SELECT totp_secret_enc, totp_pending_secret_enc, must_change_password, disabled_at
    FROM teachers WHERE id = ${teacherId}::uuid FOR NO KEY UPDATE`;
  const row = rows[0];
  if (!row) return null;
  return {
    totpSecretEnc: row.totp_secret_enc,
    totpPendingSecretEnc: row.totp_pending_secret_enc,
    mustChangePassword: row.must_change_password,
    disabledAt: row.disabled_at,
  };
}

// 없는 이메일도 같은 시간이 걸리도록 검증할 더미 해시. 모듈을 읽을 때 미리 만들어 첫 요청만 해시를 두 번 하는 일이 없게 한다
// (임의 비밀번호의 해시라 어떤 입력도 일치하지 않는다). 만드는 데 실패하면(대기열 가득 등) 다음 요청이 다시 만든다.
function makeDummyHash(): Promise<string> {
  const promise = hashPassword(randomBytes(24).toString("base64url"));
  promise.catch(() => {
    if (dummyHash === promise) dummyHash = undefined;
  });
  return promise;
}
let dummyHash: Promise<string> | undefined = makeDummyHash();
function getDummyHash(): Promise<string> {
  dummyHash ??= makeDummyHash();
  return dummyHash;
}

export type TeacherLoginInput = {
  /** 정규화(normalizeEmail)된 이메일 */
  email: string;
  /** 사용자가 입력한 그대로. 어디에도 저장·기록하지 않는다. */
  password: string;
  ip: string;
  /** 요청의 신뢰 표시 쿠키 값(__Host-classroom_tdev). 이 이메일 교사의 유효한 표시일 때만 신뢰 기기로 센다. */
  deviceCookie: string | undefined;
  /** 요청에 실려 온 기존 세션 토큰. 성공하면 폐기한다(세션 고정 방지). */
  previousSessionToken: string | undefined;
  at: Date;
};

export type TeacherLoginResult =
  | { kind: "ok"; next: "totp" | "setup"; session: CreatedSession }
  | { kind: "invalid" }
  | { kind: "locked"; retryAfterSeconds: number };

export async function loginTeacher(input: TeacherLoginInput): Promise<TeacherLoginResult> {
  const { at, email } = input;
  const teacher = await db.teacher.findUnique({
    where: { email },
    select: {
      id: true,
      passwordHash: true,
      mustChangePassword: true,
      tempPasswordExpiresAt: true,
      totpSecretEnc: true,
      totpEnabledAt: true,
      disabledAt: true,
    },
  });
  // 신뢰 표시가 이 교사의 것으로 유효하면 이메일 키 대신 교사+기기 키로 센다. 그 밖에는 모두 이메일 키다(없는 이메일 포함).
  const mark = trustedDeviceOf(teacher, input.deviceCookie, at);
  const targets = teacherLimitTargets(email, input.ip, teacher && mark ? { teacherId: teacher.id, tdid: mark.tdid } : undefined);

  // 해시를 계산하기 전에 잠금부터 보고, 시도 키(이메일 키 또는 기기 키)를 먼저 올린다. 한도를 넘은 시도는 해시 없이 거부한다.
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };
  const charge = await chargeAttempt(targets, at);
  if (!charge.allowed) return { kind: "locked", retryAfterSeconds: charge.retryAfterSeconds };

  // 없는 이메일도 해시 검증을 한 번 한다(응답 시간으로 계정 존재를 알 수 없게).
  const passwordOk = await verifyPassword(teacher?.passwordHash ?? (await getDummyHash()), input.password);
  // 없는 이메일·틀린 비밀번호·비활성 교사·만료된 임시 비밀번호를 구분하지 않는다.
  if (!teacher || !passwordOk || teacher.disabledAt || isTempPasswordExpired(teacher, at)) {
    await settleFailedCharge(targets, charge, at);
    return { kind: "invalid" };
  }
  // 비밀번호가 맞아도 이번 선차감으로 한도에 닿았다면(앞서 4번 틀림) 시도 키가 잠겼다. 이어질 TOTP가 어차피 429가 되므로
  // pending 세션을 만들지 않고 지금 잠금을 알린다.
  if (charge.attempt.newlyLocked) {
    await auditNewLocks([charge.attempt]);
    const locked = await checkLocked([targets.attempt], at);
    return { kind: "locked", retryAfterSeconds: locked?.retryAfterSeconds ?? Math.ceil(targets.attempt.lockMs / 1000) };
  }

  const session = await db.$transaction(async (tx) => {
    if (input.previousSessionToken) await revokeSession(input.previousSessionToken, at, tx);
    return createSession({ teacherId: teacher.id, mfaPending: true }, at, tx);
  });
  return { kind: "ok", next: needsSetup(teacher) ? "setup" : "totp", session };
}

export type TeacherTotpInput = {
  teacherId: string;
  /** 가드를 통과한 mfa_pending 세션의 토큰 */
  sessionToken: string;
  code: string;
  ip: string;
  /** 요청의 신뢰 표시 쿠키 값. 세션의 교사에게 유효한 표시일 때만 신뢰 기기로 센다. */
  deviceCookie: string | undefined;
  /** "이 기기 기억" 체크 여부. 켰을 때만 신뢰 표시를 발급·재전송한다(잠금 판정에는 영향 없음). */
  trustDevice: boolean;
  deviceSummary: string;
  at: Date;
};

export type TeacherTotpResult =
  /** deviceAction: 응답의 신뢰 표시 쿠키 처리. 발급 상한을 넘었으면 none (로그인은 성공한다). */
  | { kind: "ok"; session: CreatedSession; deviceAction: DeviceCookieAction }
  | { kind: "invalid" }
  /** 첫 로그인 설정을 마치지 않은 교사 */
  | { kind: "setup_required" }
  | { kind: "locked"; retryAfterSeconds: number };

export async function completeTeacherTotp(input: TeacherTotpInput): Promise<TeacherTotpResult> {
  const { at } = input;
  const teacher = await db.teacher.findUnique({
    where: { id: input.teacherId },
    select: { id: true, email: true, mustChangePassword: true, totpSecretEnc: true, totpEnabledAt: true, disabledAt: true },
  });
  if (!teacher || teacher.disabledAt) return { kind: "invalid" };
  // 설정이 끝나지 않은 교사는 TOTP 경로로 정식 세션을 받을 수 없다(잠금·횟수와 무관하게 거부).
  if (needsSetup(teacher) || !teacher.totpSecretEnc) return { kind: "setup_required" };

  // 이 요청의 표시가 세션의 교사에게 유효하면 기기 키로 센다. 비밀번호 단계에서 어느 키였는지는 보지 않는다:
  // 표시 없는 요청은 어떤 경로로 왔든 이메일 키를 쓰므로 비밀번호를 아는 공격자의 TOTP 추측 한도는 그대로다.
  const mark = trustedDeviceOf(teacher, input.deviceCookie, at);
  const targets = teacherLimitTargets(teacher.email, input.ip, mark ? { teacherId: teacher.id, tdid: mark.tdid } : undefined);
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };

  // 6자리 숫자가 아니면 검증에 들어갈 수 없으므로 세지 않는다.
  if (!isWellFormedTotpCode(input.code)) return { kind: "invalid" };
  const charge = await chargeAttempt(targets, at);
  if (!charge.allowed) return { kind: "locked", retryAfterSeconds: charge.retryAfterSeconds };

  const secret = teacher.totpSecretEnc;
  const check = verifyTotpCode(decryptSecret(secret, teacher.id), input.code, at);
  const enrolledAt = teacher.totpEnabledAt!; // needsSetup이 아니므로 null이 아니다
  const outcome = check.valid
    ? await db.$transaction(async (tx) => {
        // 검증 이후 reset·비활성화가 끼어들었다면 승격하지 않는다. 행을 잡고 있는 동안 그들은 기다린다.
        const row = await lockTeacherRow(tx, teacher.id);
        if (!row || row.disabledAt || row.totpSecretEnc !== secret || row.mustChangePassword) return null;
        // 같은 step의 코드는 한 번만 쓸 수 있다. 이미 쓴 step이면(재사용) 실패로 센다.
        if (!(await claimTotpStep(teacher.id, check.step, at, tx))) return null;
        const promoted = await promoteMfaSession(input.sessionToken, at, tx);
        if (!promoted) return null;
        await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.login", meta: { ua: input.deviceSummary } }, tx);
        // 신뢰 표시는 정식 세션과 함께 정해 같은 트랜잭션에서 발급 수를 센다.
        const deviceAction = await decideDeviceCookie(
          tx,
          { id: teacher.id, enrolledAt },
          { trust: input.trustDevice, mark, cookie: input.deviceCookie },
          at,
        );
        return { session: promoted, deviceAction };
      })
    : null;

  if (!outcome) {
    await settleFailedCharge(targets, charge, at);
    return { kind: "invalid" };
  }
  await clearTeacherFailures(targets.attempt);
  return { kind: "ok", ...outcome };
}
