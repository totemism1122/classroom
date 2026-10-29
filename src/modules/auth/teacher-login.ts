import { randomBytes } from "node:crypto";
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
import { claimTotpStep, verifyTotpCode } from "./totp";
import { decryptSecret } from "./totp-secret";

// 교사 로그인의 본체 (ADR 0012 재사용, ADR 0014). HTTP 처리(Origin·본문·쿠키)는 app/api/auth/teacher/**가 맡는다.
// 흐름: 비밀번호(auth/teacher) → mfa_pending 세션 → TOTP(auth/teacher/totp) 또는 첫 로그인 설정(setup/finish) → 정식 세션.
// 잠금은 이메일 키 5회/15분 + IP 상한이며, 비밀번호 실패와 TOTP 실패를 합산한다.
// 비밀번호 단계 성공은 카운트를 지우지 않는다: 지우면 비밀번호를 아는 사람이 TOTP를 무제한 추측할 수 있다.
// 정식 세션을 받은 뒤에만 이메일 키의 실패 기록을 지운다.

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

/** 실패 1회를 이메일·IP 키에 센다. 잠금이 걸리는 순간만 audit에 남기고 입력값은 싣지 않는다. */
export async function recordTeacherFailure(targets: LimitTarget[], at: Date): Promise<void> {
  for (const failure of await recordFailure(targets, at)) {
    if (!failure.newlyLocked) continue;
    await record({ actorType: "system", actorId: null, action: "teacher.login.locked", meta: { scope: failure.scope } });
  }
}

/** 로그인에 성공한 이메일의 실패 기록을 지운다(커밋 뒤). 지우기에 실패해도 로그인은 끝났으므로 로그만 남긴다. */
export async function clearTeacherFailures(email: string): Promise<void> {
  await clearDevice(limitKey("teacher:email", email)).catch((error: unknown) => console.error(error));
}

// 없는 이메일도 같은 시간이 걸리도록 검증할 더미 해시. 프로세스당 한 번 만든다(임의 비밀번호의 해시라 어떤 입력도 일치하지 않는다).
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(24).toString("base64url")).catch((error: unknown) => {
    dummyHash = undefined; // 대기열이 가득 찼던 경우 다음 요청이 다시 만든다
    throw error;
  });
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

  // 해시를 계산하기 전에 잠금부터 본다.
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };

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
  const tempExpired =
    !!teacher?.mustChangePassword && teacher.tempPasswordExpiresAt !== null && teacher.tempPasswordExpiresAt <= at;
  // 없는 이메일·틀린 비밀번호·비활성 교사·만료된 임시 비밀번호를 구분하지 않는다.
  if (!teacher || !passwordOk || teacher.disabledAt || tempExpired) {
    await recordTeacherFailure(targets.all, input.at);
    return { kind: "invalid" };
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

  const check = verifyTotpCode(decryptSecret(teacher.totpSecretEnc, teacher.id), input.code, at);
  const session = check.valid
    ? await db.$transaction(async (tx) => {
        // 같은 step의 코드는 한 번만 쓸 수 있다. 이미 쓴 step이면(재사용) 실패로 센다.
        if (!(await claimTotpStep(teacher.id, check.step, at, tx))) return null;
        const promoted = await promoteMfaSession(input.sessionToken, at, tx);
        if (!promoted) return null;
        await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.login", meta: { ua: input.deviceSummary } }, tx);
        return promoted;
      })
    : null;

  if (!session) {
    await recordTeacherFailure(targets.all, at);
    return { kind: "invalid" };
  }
  await clearTeacherFailures(teacher.email);
  return { kind: "ok", session };
}
