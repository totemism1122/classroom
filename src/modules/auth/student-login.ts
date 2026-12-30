import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";
import { hashCode, isWellFormedCode, normalizeCode } from "./code";
import { noteDuplicateSessions } from "./duplicate-session";
import { hashGate } from "./hash-gate";
import {
  DEVICE_MAX_FAILURES,
  DEVICE_RULE,
  TRUSTED_BYPASS_MAX,
  TRUSTED_BYPASS_RULE,
  TRUST_ISSUE_RULE,
  TRUST_ISSUE_MAX,
  checkLocked,
  clearDevice,
  limitKey,
  limitTarget,
  studentLimitTarget,
  bump,
  studentIpTarget,
  type Lock,
  type LimitTarget,
} from "./rate-limit";
import { issueRemember, revokeRememberByCookie, type RememberCookie } from "./remember";
import { createSession, revokeSession, type CreatedSession } from "./session";

// 학생 코드 로그인의 본체 (ADR 0012). HTTP 처리(Origin·본문·쿠키)는 app/api/auth/student/route.ts가 맡는다.
// 순서: 잠금 확인 → 형식 검사 → Argon2id 해시(동시 실행 상한) → code_hash 조회 → active 학생만 성공.

export type StudentLoginInput = {
  /** 사용자가 입력한 그대로. 어디에도 저장·기록하지 않는다. */
  code: string;
  /** 형식이 맞는 did(tag 제외). 없으면 기기 키 행을 만들지 않고 IP 행만 쓴다. */
  did: string | undefined;
  /** 유효한 서명이 있는 신뢰 기기: IP가 잠겨 있어도 시도할 수 있다(하루 10회 한도, 기기 잠금은 그대로, 실패는 IP 행에도 센다). */
  trusted: boolean;
  ip: string;
  /** 감사 기록용 기기 요약 (summarizeUserAgent의 결과). remember 토큰의 device_label로도 쓴다. */
  deviceSummary: string;
  /** "이 기기 기억" 요청. 강좌가 허용할 때만 실제로 발급한다(ADR 0013). */
  remember: boolean;
  /** 요청에 실려 온 remember 쿠키 값. validator가 맞으면 이 로그인과 같은 트랜잭션에서 폐기한다(공용 기기에서 남의 remember가 되살아나지 않게, ADR 0013). */
  previousRememberCookie: string | undefined;
  /** 요청에 실려 온 기존 세션 토큰. 성공하면 폐기한다(세션 고정 방지). */
  previousSessionToken: string | undefined;
  at: Date;
};

export type StudentLoginResult =
  | {
      kind: "ok";
      courseId: string;
      session: CreatedSession;
      /** 응답 did 쿠키에 서명을 붙일지. 신뢰 표시 발급이 학생당 한도를 넘으면 false (로그인은 성공한다). */
      trustDevice: boolean;
      /** 발급한 remember 쿠키. 요청하지 않았거나 강좌가 OFF면 null (로그인은 성공한다). */
      remember: RememberCookie | null;
    }
  /** remaining: 이 기기에서 몇 번 더 틀리면 잠기는지. 0이면 이 실패로 잠겼다. 말할 수 없으면 없다(이슈 287). */
  | { kind: "invalid"; remaining?: number }
  | { kind: "locked"; retryAfterSeconds: number };

/**
 * IP 잠금 확인. 잠겨 있으면 그 잠금을 돌려준다(호출한 쪽이 locked로 응답한다). 잠기지 않았으면 null, 면제를 써서 지나가면 "bypassed".
 * 서명이 유효한 신뢰 기기(did 있음)는 IP가 잠겨 있어도 시도할 수 있다. 면제를 실제로 쓰는 시도는 해시를 계산하기 전에 원자적으로 먼저 센다(동시 요청으로 앞지를 수 없다).
 * 하루 10회를 넘으면 해시 없이 거부한다. 성공해도 지우지 않는다. IP가 잠기지 않았을 때는 이 카운터를 건드리지 않는다.
 */
async function checkIpLock(
  ipTarget: LimitTarget,
  device: { did: string | undefined; trusted: boolean },
  at: Date,
): Promise<Lock | "bypassed" | null> {
  const ipLock = await checkLocked([ipTarget], at);
  if (!ipLock) return null;
  if (!device.trusted || !device.did) return ipLock;
  const bypass = limitTarget("student:trusted-bypass", device.did, TRUSTED_BYPASS_RULE, "trusted-bypass");
  const [used] = await bump([bypass], at);
  if (used.newlyLocked) {
    await record({ actorType: "system", actorId: null, action: "student.login.locked", meta: { scope: used.scope } });
  }
  if (used.failCount > TRUSTED_BYPASS_MAX) {
    const exhausted = await checkLocked([bypass], at);
    return { retryAfterSeconds: exhausted?.retryAfterSeconds ?? ipLock.retryAfterSeconds };
  }
  return "bypassed";
}

/**
 * 응답 did 쿠키에 서명을 붙일지(신뢰 표시 발급) 정한다. 학생당 90일에 5개까지다. 이미 신뢰 표시가 있는 did를 다시 내려줄 때는 세지 않는다.
 * 넘으면 로그인은 성공시키되 새 did에 서명을 붙이지 않는다(센 뒤 한도와 비교하므로 동시 로그인에도 5개를 넘지 않는다).
 */
async function decideTrust(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  studentId: string,
  alreadyTrusted: boolean,
  at: Date,
): Promise<boolean> {
  if (alreadyTrusted) return true;
  const [issued] = await bump([studentLimitTarget("student:trust-issue", studentId, TRUST_ISSUE_RULE, "trust-issue")], at, tx);
  return issued.failCount <= TRUST_ISSUE_MAX;
}

export async function loginStudent(input: StudentLoginInput): Promise<StudentLoginResult> {
  const { at } = input;
  const device = input.did ? [limitTarget("student:did", input.did, DEVICE_RULE, "device")] : [];
  const ipTarget = studentIpTarget(input.ip);
  const targets = [...device, ipTarget]; // 실패는 둘 다에 센다

  const deviceLock = device.length > 0 ? await checkLocked(device, at) : null;
  if (deviceLock) return { kind: "locked", retryAfterSeconds: deviceLock.retryAfterSeconds };

  const ipLock = await checkIpLock(ipTarget, { did: input.did, trusted: input.trusted }, at);
  if (ipLock && ipLock !== "bypassed") return { kind: "locked", retryAfterSeconds: ipLock.retryAfterSeconds };

  const fail = async (): Promise<StudentLoginResult> => {
    // 실패는 하나씩 audit에 남기지 않는다. 잠금이 걸리는 순간만 남기고 입력값은 싣지 않는다.
    const failures = await bump(targets, at);
    for (const failure of failures) {
      if (!failure.newlyLocked) continue;
      await record({ actorType: "system", actorId: null, action: "student.login.locked", meta: { scope: failure.scope } });
    }
    // 남은 횟수는 기기 키의 횟수로만 만든다(IP의 숫자는 싣지 않는다). 면제를 쓰는 시도는 면제 한도가 먼저 닿을 수 있어, 잠금이 걸린 때만 말한다.
    const counted = failures.find((failure) => failure.scope === "device");
    const remaining = counted ? Math.max(0, DEVICE_MAX_FAILURES - counted.failCount) : undefined;
    return { kind: "invalid", remaining: ipLock === "bypassed" && remaining !== 0 ? undefined : remaining };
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

  // 세션 발급·폐기·감사·알림은 한 트랜잭션이다. 어느 하나가 실패하면 쿠키를 못 받은 활성 세션이 남지 않도록 모두 되돌린다.
  // 잠금 순서(ADR 0013 '잠금'): 학생 행 → remember 토큰 → 세션. 아래 첫 문장이 학생 행을 잠그고, 토큰 행을 세션 행보다 먼저 잠가 도난 처리(토큰 → 세션)와 교차 대기하지 않는다.
  const committed = await db.$transaction(async (tx) => {
    // 첫 문장: 조회 뒤에 재발급·비활성화가 커밋됐을 수 있으므로 학생 행을 code_hash·status로 다시 확인하며 잠근다.
    // 진행 중인 재발급(학생 행 UPDATE)이 있으면 여기서 기다렸다가 커밋 뒤의 값으로 다시 판정하므로, 구 코드로는 행이 없다.
    // 재발급·비활성화도 학생 행을 가장 먼저 잠그므로, 그 뒤에 만들어진 세션·remember는 폐기 트랜잭션이 함께 본다(7절 "재발급 후 구 코드 불가").
    // 전체 잠금 순서(ADR 0013): 강좌(id 순) → 학생 행(NO KEY UPDATE) → remember 토큰 → 세션 → 학생의 key 열 UPDATE(FOR UPDATE).
    const [stillValid] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM students WHERE id = ${student.id}::uuid AND code_hash = ${codeHash} AND status = 'active' FOR NO KEY UPDATE`;
    if (!stillValid) return null;
    // 이 기기에 남아 있던 remember(다른 학생 것이든 같은 학생 것이든)는 새로 발급하든 아니든 폐기한다.
    // 먼저 폐기해야 같은 기기의 재로그인이 3기기 슬롯을 더 차지하지 않는다.
    if (input.previousRememberCookie) await revokeRememberByCookie(input.previousRememberCookie, at, tx);
    // remember 발급도 같은 트랜잭션이다. 쿠키를 못 받은 토큰이나 토큰 없는 성공 응답이 남지 않는다.
    const remember = input.remember ? await issueRemember(tx, { studentId: student.id, deviceLabel: input.deviceSummary, at }) : null;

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

    await noteDuplicateSessions(
      tx,
      { id: student.id, courseId: student.courseId, number: student.number, name: student.name, teacherId: student.course.teacherId },
      at,
    );

    const trust = await decideTrust(tx, student.id, input.trusted, at);
    return { session: created, trustDevice: trust, remember };
  });
  if (!committed) return fail(); // 조회와 트랜잭션 사이에 코드가 바뀌었거나 비활성화됐다: 일반 실패와 같다
  const { session, trustDevice, remember } = committed;

  // 성공한 기기의 실패 기록은 커밋된 뒤에 지운다. 지우기에 실패해도 로그인은 이미 끝났으므로 남은 기록은 만료로 사라진다.
  if (input.did) {
    await clearDevice(limitKey("student:did", input.did)).catch((error: unknown) => console.error(error));
  }

  return { kind: "ok", courseId: student.courseId, session, trustDevice, remember };
}
