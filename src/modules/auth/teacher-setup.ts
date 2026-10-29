import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { checkLocked } from "./rate-limit";
import { hashPassword, validateNewPassword, verifyPassword } from "./password";
import { promoteMfaSession, revokeAllForTeacher, type CreatedSession } from "./session";
import { clearTeacherFailures, needsSetup, recordTeacherFailure, teacherLimitTargets } from "./teacher-login";
import { buildOtpauthUri, claimTotpStep, generateTotpSecret, verifyTotpCode } from "./totp";
import { decryptSecret, encryptSecret } from "./totp-secret";

// 첫 로그인 설정 (ADR 0014): 임시 비밀번호로 들어온 mfa_pending 세션이 새 비밀번호와 TOTP를 정하고 정식 세션을 받는다.
// 이미 설정을 마친 교사(비밀번호만 아는 공격자)가 TOTP를 바꿔치기하지 못하도록, 설정이 필요한 교사에게만 열린다.

export type SetupStartResult =
  | { kind: "ok"; otpauthUri: string }
  /** 이미 설정을 마친 교사이거나 없는 교사 */
  | { kind: "not_required" };

/** pending 비밀을 새로 만들어 암호화 저장한다. 다시 부르면 비밀을 새로 만들어 앞의 것은 무효가 된다. */
export async function startTeacherSetup(teacherId: string): Promise<SetupStartResult> {
  const teacher = await db.teacher.findUnique({
    where: { id: teacherId },
    select: { id: true, email: true, mustChangePassword: true, totpSecretEnc: true, totpEnabledAt: true, disabledAt: true },
  });
  if (!teacher || teacher.disabledAt || !needsSetup(teacher)) return { kind: "not_required" };

  const secret = generateTotpSecret();
  await db.teacher.update({ where: { id: teacher.id }, data: { totpPendingSecretEnc: encryptSecret(secret, teacher.id) } });
  return { kind: "ok", otpauthUri: buildOtpauthUri(teacher.email, secret) };
}

/** 트랜잭션을 되돌리려고 던진다 (커밋하지 않고 결과만 전달) */
class SetupAbort extends Error {
  constructor(readonly reason: "stale" | "replay") {
    super(reason);
  }
}

export type SetupFinishInput = {
  teacherId: string;
  /** 가드를 통과한 mfa_pending 세션의 id와 토큰 */
  sessionId: string;
  sessionToken: string;
  /** 사용자가 입력한 그대로. 어디에도 저장·기록하지 않는다. */
  newPassword: string;
  code: string;
  ip: string;
  deviceSummary: string;
  at: Date;
};

export type SetupFinishResult =
  | { kind: "ok"; session: CreatedSession }
  | { kind: "invalid" } // TOTP 불일치·재사용 (실패 횟수에 합산)
  | { kind: "policy"; message: string }
  | { kind: "not_required" }
  /** setup/start를 아직 부르지 않았다 */
  | { kind: "no_pending" }
  /** 검증하는 사이에 setup/start가 다시 불려 비밀이 바뀌었다 */
  | { kind: "stale" }
  | { kind: "locked"; retryAfterSeconds: number };

export async function finishTeacherSetup(input: SetupFinishInput): Promise<SetupFinishResult> {
  const { at } = input;
  const teacher = await db.teacher.findUnique({
    where: { id: input.teacherId },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      mustChangePassword: true,
      totpSecretEnc: true,
      totpEnabledAt: true,
      totpPendingSecretEnc: true,
      disabledAt: true,
    },
  });
  if (!teacher || teacher.disabledAt || !needsSetup(teacher)) return { kind: "not_required" };
  if (!teacher.totpPendingSecretEnc) return { kind: "no_pending" };

  const targets = teacherLimitTargets(teacher.email, input.ip);
  const lock = await checkLocked(targets.all, at);
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };

  // 정책 위반은 TOTP 코드를 쓰기 전에 걸러, 코드(와 그 step)를 헛되이 쓰지 않게 한다. 실패 횟수에는 세지 않는다.
  const policy = validateNewPassword(input.newPassword);
  if (!policy.ok) return { kind: "policy", message: policy.message };
  // 임시 비밀번호(또는 지금 쓰는 비밀번호) 그대로는 안 된다.
  if (await verifyPassword(teacher.passwordHash, input.newPassword)) {
    return { kind: "policy", message: "현재(임시) 비밀번호와 다른 비밀번호를 입력해 주세요." };
  }

  const check = verifyTotpCode(decryptSecret(teacher.totpPendingSecretEnc, teacher.id), input.code, at);
  if (!check.valid) {
    await recordTeacherFailure(targets.all, at);
    return { kind: "invalid" };
  }
  const newHash = await hashPassword(input.newPassword);

  // 비밀번호 해시·TOTP 확정·임시 상태 해제·세션 승격은 한 트랜잭션이다. 하나라도 실패하면 모두 되돌린다.
  let session: CreatedSession;
  try {
    session = await db.$transaction(async (tx) => {
      // 검증한 pending 비밀이 그대로일 때만 확정한다(그 사이 start가 다시 불렸으면 건드리지 않는다).
      const { count } = await tx.teacher.updateMany({
        where: { id: teacher.id, disabledAt: null, totpPendingSecretEnc: teacher.totpPendingSecretEnc },
        data: {
          passwordHash: newHash,
          totpSecretEnc: teacher.totpPendingSecretEnc,
          totpEnabledAt: at,
          totpPendingSecretEnc: null,
          mustChangePassword: false,
          tempPasswordExpiresAt: null,
        },
      });
      if (count !== 1) throw new SetupAbort("stale");
      // 같은 step의 코드를 다른 요청에서 다시 쓸 수 없게 한다.
      if (!(await claimTotpStep(teacher.id, check.step, at, tx))) throw new SetupAbort("replay");
      // 이 세션(승격 대상)만 남기고 이 교사의 다른 세션은 모두 폐기한다(비밀번호가 바뀌었다).
      await revokeAllForTeacher(teacher.id, at, tx, input.sessionId);
      const promoted = await promoteMfaSession(input.sessionToken, at, tx);
      if (!promoted) throw new SetupAbort("stale");
      await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.setup" }, tx);
      await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.login", meta: { ua: input.deviceSummary } }, tx);
      return promoted;
    });
  } catch (error) {
    if (!(error instanceof SetupAbort)) throw error;
    if (error.reason === "stale") return { kind: "stale" };
    await recordTeacherFailure(targets.all, at); // 같은 step의 재사용
    return { kind: "invalid" };
  }

  await clearTeacherFailures(teacher.email);
  return { kind: "ok", session };
}
