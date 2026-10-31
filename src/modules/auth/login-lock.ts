import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { UNLOCK_MAX, UNLOCK_RULE, checkLocked, limitTarget, recordFailure, studentIpTarget } from "./rate-limit";
import { UNKNOWN_IP } from "./request-info";

// 학생 로그인 IP 잠금의 확인·해제 (ADR 0016, ADR 0012 이월). 호출하는 라우트가 requireTeacher(courseId)를 통과한 뒤에만 부른다.
// 대상은 요청한 교사의 접속 IP 하나뿐이다. 교사가 키나 IP를 지정하는 입력은 없다. 기기(did) 잠금과 신뢰 기기 면제 한도는 건드리지 않는다.
// 해제는 교사별로 1시간에 UNLOCK_MAX번까지다: "200회 시도 → 해제"를 되풀이해 IP 상한을 무력화하는 것을 막는다.

export type IpLockState = { locked: boolean; retryAfterSeconds: number | null };

const assertKnownIp = (ip: string) => {
  // IP를 알 수 없으면 "unknown" 하나의 공용 키로 묶인다(ADR 0012). 그것을 풀면 접속 주소를 알 수 없는 모든 요청에 영향을 주므로 풀지 않는다.
  if (ip === UNKNOWN_IP) throw new HttpError(409, "접속 주소를 확인할 수 없어 잠금을 확인하지 못했습니다.", "ip_unknown");
};

export async function getIpLock(ip: string, at: Date): Promise<IpLockState> {
  assertKnownIp(ip);
  const lock = await checkLocked([studentIpTarget(ip)], at);
  return { locked: lock !== null, retryAfterSeconds: lock?.retryAfterSeconds ?? null };
}

/**
 * 지금 잠겨 있는 IP 행만 지운다(카운트도 함께 0). 잠기지 않은 IP는 아무것도 세지 않고 건드리지 않는다.
 * 잠긴 IP를 풀려는 시도는 교사별 상한에 먼저 센다(동시 요청으로 앞지를 수 없다). 상한을 넘으면 429와 Retry-After.
 * 풀린 경우에만 audit(student.login.unlock)을 같은 트랜잭션에 남긴다. IP·키는 싣지 않는다.
 */
export async function releaseIpLock(teacherId: string, courseId: string, ip: string, at: Date): Promise<{ released: boolean }> {
  assertKnownIp(ip);
  const target = studentIpTarget(ip);
  if ((await checkLocked([target], at)) === null) return { released: false };

  const budget = limitTarget("teacher:unlock", teacherId, UNLOCK_RULE, "unlock");
  const [used] = await recordFailure([budget], at);
  if (used.failCount > UNLOCK_MAX) {
    const wait = await checkLocked([budget], at);
    throw new HttpError(429, "잠금 해제를 너무 자주 했습니다. 잠시 후 다시 시도해 주세요.", "too_many_unlocks", {
      "Retry-After": String(wait?.retryAfterSeconds ?? UNLOCK_RULE.lockMs / 1000),
    });
  }

  return db.$transaction(async (tx) => {
    const { count } = await tx.loginAttempt.deleteMany({ where: { key: target.key, lockedUntil: { gt: at } } });
    if (count > 0) {
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "student.login.unlock", meta: { scope: "ip" } }, tx);
    }
    return { released: count > 0 };
  });
}
