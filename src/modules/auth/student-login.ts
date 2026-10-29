import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { hashCode, isWellFormedCode, normalizeCode } from "./code";
import { createGate } from "./hash-gate";
import {
  DEVICE_MAX_FAILURES,
  HASH_CONCURRENCY,
  HASH_QUEUE,
  IP_MAX_FAILURES,
  checkLocked,
  clearDevice,
  limitKey,
  recordFailure,
  type LimitTarget,
} from "./rate-limit";
import { createSession, revokeSession, type CreatedSession } from "./session";

// 학생 코드 로그인의 본체 (ADR 0012). HTTP 처리(Origin·본문·쿠키)는 app/api/auth/student/route.ts가 맡는다.
// 순서: 잠금 확인 → 형식 검사 → Argon2id 해시(동시 실행 상한) → code_hash 조회 → active 학생만 성공.

const hashGate = createGate(HASH_CONCURRENCY, HASH_QUEUE);

export type StudentLoginInput = {
  /** 사용자가 입력한 그대로. 어디에도 저장·기록하지 않는다. */
  code: string;
  /** 형식이 맞는 did(tag 제외). 없으면 기기 키 행을 만들지 않고 IP 행만 쓴다. */
  did: string | undefined;
  /** did 서명이 맞는 신뢰 기기: IP 잠금을 받지 않는다(기기 잠금은 그대로, 실패는 IP 행에도 센다). */
  trusted: boolean;
  ip: string;
  /** 감사 기록용 기기 요약 (summarizeUserAgent의 결과) */
  deviceSummary: string;
  /** 요청에 실려 온 기존 세션 토큰. 성공하면 폐기한다(세션 고정 방지). */
  previousSessionToken: string | undefined;
  at: Date;
};

export type StudentLoginResult =
  | { kind: "ok"; courseId: string; session: CreatedSession }
  | { kind: "invalid" }
  | { kind: "locked"; retryAfterSeconds: number };

function limitTargets(did: string | undefined, ip: string) {
  const device: LimitTarget[] = did ? [{ key: limitKey("student:did", did), max: DEVICE_MAX_FAILURES, scope: "device" }] : [];
  const ipTarget: LimitTarget = { key: limitKey("student:ip", ip), max: IP_MAX_FAILURES, scope: "ip" };
  return { device, ipTarget };
}

export async function loginStudent(input: StudentLoginInput): Promise<StudentLoginResult> {
  const { at } = input;
  const { device, ipTarget } = limitTargets(input.did, input.ip);
  const targets = [...device, ipTarget]; // 실패는 둘 다에 센다
  const lockTargets = input.trusted ? device : targets; // 신뢰 기기는 IP 잠금 검사를 건너뛴다

  const lock = lockTargets.length > 0 ? await checkLocked(lockTargets, at) : null;
  if (lock) return { kind: "locked", retryAfterSeconds: lock.retryAfterSeconds };

  const fail = async (): Promise<StudentLoginResult> => {
    // 실패는 하나씩 audit에 남기지 않는다. 잠금이 걸리는 순간만 남기고 입력값은 싣지 않는다.
    for (const scope of await recordFailure(targets, at)) {
      await record({ actorType: "system", actorId: null, action: "student.login.locked", meta: { scope } });
    }
    return { kind: "invalid" };
  };

  const code = normalizeCode(input.code);
  if (!isWellFormedCode(code)) return fail();

  const codeHash = await hashGate.run(() => hashCode(code));
  const student = await db.student.findUnique({
    where: { codeHash },
    select: { id: true, status: true, courseId: true, number: true, name: true, course: { select: { teacherId: true } } },
  });
  // 없는 코드와 inactive 학생을 구분하지 않는다.
  if (!student || student.status !== "active") return fail();

  if (input.did) await clearDevice(limitKey("student:did", input.did));

  // 세션 발급·폐기·감사·알림은 한 트랜잭션이다. 어느 하나가 실패하면 쿠키를 못 받은 활성 세션이 남지 않도록 모두 되돌린다.
  const session = await db.$transaction(async (tx) => {
    if (input.previousSessionToken) await revokeSession(input.previousSessionToken, at, tx);
    const created = await createSession({ studentId: student.id }, at, tx);
    await record(
      {
        actorType: "student",
        actorId: student.id,
        courseId: student.courseId,
        action: "student.login",
        meta: { ua: input.deviceSummary },
      },
      tx,
    );

    // 같은 학생의 활성 세션이 2개 이상이면 교사 대시보드 경고용 알림을 남긴다(읽지 않은 같은 종류가 없을 때만).
    const activeSessions = await tx.session.count({
      where: { studentId: student.id, revokedAt: null, expiresAt: { gt: at } },
    });
    if (activeSessions >= 2) {
      const pending = await tx.notification.findFirst({
        where: { studentId: student.id, kind: "duplicate_session", readAt: null },
        select: { id: true },
      });
      if (!pending) {
        await tx.notification.create({
          data: {
            teacherId: student.course.teacherId,
            courseId: student.courseId,
            studentId: student.id,
            kind: "duplicate_session",
            body: `${student.number}번${student.name ? ` ${student.name}` : ""} 학생이 여러 기기에서 동시에 로그인해 있습니다.`,
          },
        });
      }
    }
    return created;
  });

  return { kind: "ok", courseId: student.courseId, session };
}
