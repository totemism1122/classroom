import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { hashPassword, validateNewPassword, verifyPassword } from "./password";
import { createSession, revokeAllForTeacher, type CreatedSession } from "./session";
import { decideDeviceCookie, isTempPasswordExpired, lockTeacherRow } from "./teacher-login";
import type { DeviceCookieAction } from "./teacher-device";

// 임시 비밀번호 교체 (ADR 0014, 0021): 초대·초기화·복구로 받은 임시 비밀번호로 들어온 교사(must_change_password)가 새 비밀번호를 정한다.
// 교체 전에는 requireTeacher가 거부하므로 이 라우트(requirePasswordChange)만 쓸 수 있다. 이미 교체를 마친 교사에게는 열리지 않는다.
// 이 라우트는 추측 단계가 아니다: 세션이 이미 임시 비밀번호를 안다는 증거라 실패 횟수를 세지 않는다.

export type PasswordChangeInput = {
  teacherId: string;
  /** 가드를 통과한 세션의 id. 트랜잭션에서 아직 살아 있는지 다시 확인한다(가드 뒤에 reset이 폐기했을 수 있다). */
  sessionId: string;
  /** 사용자가 입력한 그대로. 어디에도 저장·기록하지 않는다. */
  newPassword: string;
  /** 요청의 신뢰 표시 쿠키 값. 같은 교사의 낡은 표시를 지우는 데만 쓴다(교체 전 교사는 신뢰 기기가 아니다). */
  deviceCookie: string | undefined;
  /** "이 기기 기억" 체크 여부. 켰을 때만 신뢰 표시를 발급한다. */
  trustDevice: boolean;
  at: Date;
};

export type PasswordChangeResult =
  /** deviceAction: 응답의 신뢰 표시 쿠키 처리. 발급 상한을 넘었으면 none (교체는 성공한다). */
  | { kind: "ok"; session: CreatedSession; deviceAction: DeviceCookieAction }
  | { kind: "policy"; message: string }
  /** 이미 교체를 마쳤거나 없는·비활성 교사 */
  | { kind: "not_required" }
  /** 로그인한 뒤 임시 비밀번호의 유효기간이 지났다 */
  | { kind: "expired" }
  /** 검증하는 사이에 reset·비활성화가 끼어들었거나 이 세션이 폐기·만료됐다 */
  | { kind: "stale" };

export async function changeTemporaryPassword(input: PasswordChangeInput): Promise<PasswordChangeResult> {
  const { at } = input;
  const teacher = await db.teacher.findUnique({
    where: { id: input.teacherId },
    select: { id: true, passwordHash: true, mustChangePassword: true, tempPasswordExpiresAt: true, disabledAt: true },
  });
  if (!teacher || teacher.disabledAt || !teacher.mustChangePassword) return { kind: "not_required" };
  if (isTempPasswordExpired(teacher, at)) return { kind: "expired" };

  const policy = validateNewPassword(input.newPassword);
  if (!policy.ok) return { kind: "policy", message: policy.message };
  // 임시 비밀번호(또는 지금 쓰는 비밀번호) 그대로는 안 된다.
  if (await verifyPassword(teacher.passwordHash, input.newPassword)) {
    return { kind: "policy", message: "현재(임시) 비밀번호와 다른 비밀번호를 입력해 주세요." };
  }
  const newHash = await hashPassword(input.newPassword);

  // 비밀번호 해시·임시 상태 해제·세션 교체는 한 트랜잭션이다. 하나라도 실패하면 모두 되돌린다.
  const done = await db.$transaction(async (tx) => {
    // 교사 행을 잡고 다시 확인한다: 비활성이 아니고, 아직 교체 전이고, 비교한 비밀번호 그대로이고, 이 세션이 살아 있어야 한다.
    // (그 사이 reset·비활성화가 커밋됐다면 건드리지 않는다. 잡고 있는 동안 reset·비활성화는 기다린다.)
    const row = await lockTeacherRow(tx, teacher.id);
    if (!row || row.disabledAt || !row.mustChangePassword || row.passwordHash !== teacher.passwordHash) return null;
    // 가드를 통과한 뒤 reset이 커밋됐다면 해시는 reset의 값을 읽은 것이라 위 비교를 통과한다. 그 세션은 reset이 폐기했으므로 여기서 걸러진다.
    const alive = await tx.session.count({ where: { id: input.sessionId, teacherId: teacher.id, revokedAt: null, expiresAt: { gt: at } } });
    if (alive !== 1) return null;
    await tx.teacher.update({
      where: { id: teacher.id },
      data: { passwordHash: newHash, mustChangePassword: false, tempPasswordExpiresAt: null, passwordChangedAt: at },
    });
    // 이 교사의 세션은 지금 것까지 모두 폐기하고 새 토큰으로 정식 세션을 발급한다(비밀번호가 바뀌었고, 세션 고정을 막는다).
    await revokeAllForTeacher(teacher.id, at, tx);
    const session = await createSession({ teacherId: teacher.id }, at, tx);
    await record({ actorType: "teacher", actorId: teacher.id, action: "teacher.password_change" }, tx);
    // "이 기기 기억"을 켰으면 신뢰 표시를 준다. 방금 바뀐 비밀번호 시각(passwordChangedAt = at)의 세대에 묶인다.
    const deviceAction = await decideDeviceCookie(
      tx,
      { id: teacher.id, passwordChangedAt: at },
      { trust: input.trustDevice, mark: undefined, cookie: input.deviceCookie },
      at,
    );
    return { session, deviceAction };
  });
  return done ? { kind: "ok", ...done } : { kind: "stale" };
}
