import { randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import {
  DEVICE_RULE,
  IP_RULE,
  checkLocked,
  clearDevice,
  limitKey,
  limitTarget,
  recordFailure,
  type LimitTarget,
} from "./rate-limit";
import { hashPassword, verifyPassword } from "./password";
import { createSession, promoteMfaSession, revokeSession, type CreatedSession } from "./session";
import { claimTotpStep, isWellFormedTotpCode, verifyTotpCode } from "./totp";
import { decryptSecret } from "./totp-secret";

// 교사 로그인의 본체 (ADR 0012 재사용, ADR 0014). HTTP 처리(Origin·본문·쿠키)는 app/api/auth/teacher/**가 맡는다.
// 흐름: 비밀번호(auth/teacher) → mfa_pending 세션 → TOTP(auth/teacher/totp) 또는 첫 로그인 설정(setup/finish) → 정식 세션.
// 잠금은 이메일 키 5회/15분 + IP 상한이며, 비밀번호 실패와 TOTP 실패를 합산한다.
// 비밀번호·TOTP·finish는 검증 전에 이메일 키를 먼저 올린다(선차감). "확인 → 검증 → 실패 기록" 순서면 동시 요청이 한도를 넘어 검증된다.
// IP 키는 실패했을 때만 센다. 비밀번호 단계 성공은 올려 둔 카운트를 지우지 않는다: 지우면 비밀번호를 아는 사람이 TOTP를 무제한 추측할 수 있다.
// 정식 세션을 받은 뒤(TOTP 또는 finish 성공)에만 이메일 키의 기록을 지운다.

export const EMAIL_RULE = DEVICE_RULE; // 5회 / 15분 / 잠금 15분

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function teacherLimitTargets(email: string, ip: string): { email: LimitTarget; ip: LimitTarget; all: LimitTarget[] } {
  const emailTarget = limitTarget("teacher:email", email, EMAIL_RULE, "email");
  const ipTarget = limitTarget("teacher:ip", ip, IP_RULE, "ip");
  return { email: emailTarget, ip: ipTarget, all: [emailTarget, ipTarget] };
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
  | { allowed: true; email: { scope: string; newlyLocked: boolean } }
  | { allowed: false; retryAfterSeconds: number };

/**
 * 비밀번호·TOTP·finish 검증 직전의 선차감: 이메일 키를 먼저 올린다(한 문장 upsert라 동시 요청도 서로 다른 값을 받는다).
 * 올린 값이 한도(max)를 넘으면 검증하지 않고 거부한다. 따라서 한 창에서 검증은 최대 max번뿐이다.
 * 검증까지 가지 않는 요청(형식 오류, 정책 위반 등)은 이 함수를 부르지 않는다.
 */
export async function chargeAttempt(targets: { email: LimitTarget }, at: Date): Promise<AttemptCharge> {
  const [charged] = await recordFailure([targets.email], at);
  if (charged.failCount > targets.email.max) {
    const lock = await checkLocked([targets.email], at);
    return { allowed: false, retryAfterSeconds: lock?.retryAfterSeconds ?? Math.ceil(targets.email.lockMs / 1000) };
  }
  return { allowed: true, email: charged };
}

/** 선차감한 시도가 실패로 끝났다: 이메일 키는 이미 셌으므로 IP 키만 세고, 이번 선차감으로 잠겼다면 audit에 남긴다. */
export async function settleFailedCharge(
  targets: { ip: LimitTarget },
  charge: Extract<AttemptCharge, { allowed: true }>,
  at: Date,
): Promise<void> {
  await auditNewLocks([charge.email]);
  await recordTeacherFailure([targets.ip], at);
}

/** 로그인에 성공한 이메일의 실패 기록을 지운다(커밋 뒤). 지우기에 실패해도 로그인은 끝났으므로 로그만 남긴다. */
export async function clearTeacherFailures(email: string): Promise<void> {
  await clearDevice(limitKey("teacher:email", email)).catch((error: unknown) => console.error(error));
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
  const targets = teacherLimitTargets(email, input.ip);

  // 해시를 계산하기 전에 잠금부터 보고, 이메일 키를 먼저 올린다. 한도를 넘은 시도는 해시 없이 거부한다.
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };
  const charge = await chargeAttempt(targets, at);
  if (!charge.allowed) return { kind: "locked", retryAfterSeconds: charge.retryAfterSeconds };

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
  // 없는 이메일도 해시 검증을 한 번 한다(응답 시간으로 계정 존재를 알 수 없게).
  const passwordOk = await verifyPassword(teacher?.passwordHash ?? (await getDummyHash()), input.password);
  // 없는 이메일·틀린 비밀번호·비활성 교사·만료된 임시 비밀번호를 구분하지 않는다.
  if (!teacher || !passwordOk || teacher.disabledAt || isTempPasswordExpired(teacher, at)) {
    await settleFailedCharge(targets, charge, at);
    return { kind: "invalid" };
  }
  // 비밀번호가 맞아도 이번 선차감으로 한도에 닿았다면(앞서 4번 틀림) 이메일 키가 잠겼다. 이어질 TOTP가 어차피 429가 되므로
  // pending 세션을 만들지 않고 지금 잠금을 알린다.
  if (charge.email.newlyLocked) {
    await auditNewLocks([charge.email]);
    const locked = await checkLocked([targets.email], at);
    return { kind: "locked", retryAfterSeconds: locked?.retryAfterSeconds ?? Math.ceil(EMAIL_RULE.lockMs / 1000) };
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
  deviceSummary: string;
  at: Date;
};

export type TeacherTotpResult =
  | { kind: "ok"; session: CreatedSession }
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

  const targets = teacherLimitTargets(teacher.email, input.ip);
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };

  // 6자리 숫자가 아니면 검증에 들어갈 수 없으므로 세지 않는다.
  if (!isWellFormedTotpCode(input.code)) return { kind: "invalid" };
  const charge = await chargeAttempt(targets, at);
  if (!charge.allowed) return { kind: "locked", retryAfterSeconds: charge.retryAfterSeconds };

  const secret = teacher.totpSecretEnc;
  const check = verifyTotpCode(decryptSecret(secret, teacher.id), input.code, at);
  const session = check.valid
    ? await db.$transaction(async (tx) => {
        // 검증 이후 reset·비활성화가 끼어들었다면 승격하지 않는다. 행을 잡고 있는 동안 그들은 기다린다.
        const row = await lockTeacherRow(tx, teacher.id);
        if (!row || row.disabledAt || row.totpSecretEnc !== secret || row.mustChangePassword) return null;
        // 같은 step의 코드는 한 번만 쓸 수 있다. 이미 쓴 step이면(재사용) 실패로 센다.
        if (!(await claimTotpStep(teacher.id, check.step, at, tx))) return null;
        const promoted = await promoteMfaSession(input.sessionToken, at, tx);
        if (!promoted) return null;
        await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.login", meta: { ua: input.deviceSummary } }, tx);
        return promoted;
      })
    : null;

  if (!session) {
    await settleFailedCharge(targets, charge, at);
    return { kind: "invalid" };
  }
  await clearTeacherFailures(teacher.email);
  return { kind: "ok", session };
}
