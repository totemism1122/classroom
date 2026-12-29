import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { TRUST_DAYS } from "./device";
import { hmacSha256 } from "./secret";

// ADR 0012. 숫자는 여기 상수로 두고 tests/db/student-login.test.ts가 고정한다.
export const DEVICE_MAX_FAILURES = 5;
export const IP_MAX_FAILURES = 200;
export const WINDOW_MS = 15 * 60_000;
export const LOCK_MS = 15 * 60_000;
/** 신뢰 기기 면제의 상한 (ADR 0012 보강) */
export const TRUSTED_BYPASS_MAX = 10;
export const TRUSTED_BYPASS_WINDOW_MS = 24 * 3600_000;
export const TRUST_ISSUE_MAX = 5;
export const TRUST_ISSUE_WINDOW_MS = TRUST_DAYS * 24 * 3600_000;
/** 교사 신뢰 표시 발급 상한: 교사당 90일에 10개 (ADR 0017) */
export const TEACHER_TRUST_ISSUE_MAX = 10;
/** Argon2id 동시 실행 수와 대기열 길이 (ADR 0008의 메모리 한계) */
/** 교사의 학생 로그인 IP 잠금 해제 상한: 교사 한 명당 1시간에 3번 (ADR 0016). 넘으면 같은 시간 동안 해제할 수 없다. */
export const UNLOCK_MAX = 3;
export const UNLOCK_WINDOW_MS = 3600_000;
export const HASH_CONCURRENCY = 4;
export const HASH_QUEUE = 50;

/** 키 종류별 한도: max회에 도달하면 lockMs 동안 잠긴다. 카운트는 첫 실패가 시작한 고정 창(windowMs)이 지나면 다시 센다(마지막 실패 기준이 아니다) */
export type LimitRule = { max: number; windowMs: number; lockMs: number };

export const DEVICE_RULE: LimitRule = { max: DEVICE_MAX_FAILURES, windowMs: WINDOW_MS, lockMs: LOCK_MS };
export const IP_RULE: LimitRule = { max: IP_MAX_FAILURES, windowMs: WINDOW_MS, lockMs: LOCK_MS };
export const TRUSTED_BYPASS_RULE: LimitRule = { max: TRUSTED_BYPASS_MAX, windowMs: TRUSTED_BYPASS_WINDOW_MS, lockMs: TRUSTED_BYPASS_WINDOW_MS };
export const TRUST_ISSUE_RULE: LimitRule = { max: TRUST_ISSUE_MAX, windowMs: TRUST_ISSUE_WINDOW_MS, lockMs: TRUST_ISSUE_WINDOW_MS };
export const TEACHER_TRUST_ISSUE_RULE: LimitRule = { max: TEACHER_TRUST_ISSUE_MAX, windowMs: TRUST_ISSUE_WINDOW_MS, lockMs: TRUST_ISSUE_WINDOW_MS };
export const UNLOCK_RULE: LimitRule = { max: UNLOCK_MAX, windowMs: UNLOCK_WINDOW_MS, lockMs: UNLOCK_WINDOW_MS };

/** 제한 대상 하나: 해시된 키, 규칙, 감사에 남길 범위 이름 */
export type LimitTarget = LimitRule & { key: string; scope: string };

/**
 * login_attempts.key = HMAC-SHA256(SESSION_SECRET, "rate-limit\0<kind>:<value>"). 원문(IP·기기 키·이메일)은 저장하지 않는다.
 * 교사 로그인(#6)은 kind를 "teacher:email" 같은 값으로 써서 같은 모듈을 쓴다.
 */
export function limitKey(kind: string, value: string): string {
  return hmacSha256("rate-limit", `${kind}:${value}`, "hex");
}

export function limitTarget(kind: string, value: string, rule: LimitRule, scope: string): LimitTarget {
  return { ...rule, key: limitKey(kind, value), scope };
}

/** 학생 로그인의 IP 키(실패 횟수·잠금). 로그인과 교사의 잠금 확인·해제(ADR 0016)가 같은 키를 쓰도록 한 곳에서 만든다. ip는 normalizeIp를 거친 값(clientIp의 결과). */
export const studentIpTarget = (ip: string): LimitTarget => limitTarget("student:ip", ip, IP_RULE, "ip");

// 학생 id로 만드는 키의 종류. 각 한도는 studentLimitTarget으로만 만들고, 학생 삭제(ADR 0028 3절)는 studentLimitKeys로 같은 키를 지운다.
export const STUDENT_LIMIT_KINDS = ["student:trust-issue", "student:attachment-upload", "student:self-export"] as const;

export const studentLimitTarget = (kind: (typeof STUDENT_LIMIT_KINDS)[number], studentId: string, rule: LimitRule, scope: string): LimitTarget =>
  limitTarget(kind, studentId, rule, scope);

export const studentLimitKeys = (studentId: string): string[] => STUDENT_LIMIT_KINDS.map((kind) => limitKey(kind, studentId));

export type Lock = { retryAfterSeconds: number };

/** 잠겨 있는 대상이 있으면 가장 늦게 풀리는 시각까지의 남은 초를 돌려준다. 없으면 null. */
export async function checkLocked(targets: LimitTarget[], at: Date): Promise<Lock | null> {
  const latest = await db.loginAttempt.aggregate({
    where: { key: { in: targets.map((t) => t.key) }, lockedUntil: { gt: at } },
    _max: { lockedUntil: true },
  });
  const until = latest._max.lockedUntil;
  if (!until) return null;
  return { retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - at.getTime()) / 1000)) };
}

export type BumpResult = {
  scope: string;
  /** 이번 사건을 포함한 현재 창의 횟수 */
  failCount: number;
  /** 이번 사건으로 한도에 닿아 새로 잠겼다 */
  newlyLocked: boolean;
};

/**
 * 사건 1회를 센다. 로그인 실패뿐 아니라 신뢰 표시 발급, 신뢰 기기 면제 사용, 교사의 IP 잠금 해제 예산, 구글 문서 재확인·문항 열람 한도도 같은 방식으로 센다. 행 하나를 한 문장(INSERT ... ON CONFLICT DO UPDATE)으로 갱신해
 * 동시 사건이 유실되지 않는다. 창이 지났고 잠금도 끝났으면 카운트를 1로 되돌린다. 한도에 도달한 그 사건이 잠금을 건다.
 * client를 주면 그 트랜잭션 안에서 센다.
 */
export async function bump(
  targets: LimitTarget[],
  at: Date,
  client: Pick<Prisma.TransactionClient, "$queryRaw"> = db,
): Promise<BumpResult[]> {
  const recorded: BumpResult[] = [];
  for (const target of targets) {
    const windowCutoff = new Date(at.getTime() - target.windowMs);
    const lockEnd = new Date(at.getTime() + target.lockMs);
    const fresh = Prisma.sql`(login_attempts.window_started_at <= ${windowCutoff}::timestamptz
      AND (login_attempts.locked_until IS NULL OR login_attempts.locked_until <= ${at}::timestamptz))`;
    const nextCount = Prisma.sql`(CASE WHEN ${fresh} THEN 1 ELSE login_attempts.fail_count + 1 END)`;
    const rows = await client.$queryRaw<{ fail_count: number }[]>`
      INSERT INTO login_attempts (key, fail_count, window_started_at, locked_until)
      VALUES (${target.key}, 1, ${at}::timestamptz, CASE WHEN 1 >= ${target.max}::int THEN ${lockEnd}::timestamptz END)
      ON CONFLICT (key) DO UPDATE SET
        fail_count = ${nextCount},
        window_started_at = CASE WHEN ${fresh} THEN ${at}::timestamptz ELSE login_attempts.window_started_at END,
        locked_until = CASE
          WHEN ${nextCount} >= ${target.max}::int
            AND (login_attempts.locked_until IS NULL OR login_attempts.locked_until <= ${at}::timestamptz)
            THEN ${lockEnd}::timestamptz
          WHEN ${fresh} THEN NULL
          ELSE login_attempts.locked_until
        END
      RETURNING fail_count`;
    // 행 잠금 때문에 동시 사건의 fail_count는 모두 다르다. 한도에 닿은 사건 하나만 잠금을 건 것이다.
    const failCount = rows[0]?.fail_count ?? 0;
    recorded.push({ scope: target.scope, failCount, newlyLocked: failCount === target.max });
  }
  return recorded;
}

/** 성공한 기기의 실패 기록을 지운다 (IP·신뢰 기기 상한 기록은 지우지 않는다: 성공으로 상한을 되돌릴 수 없어야 한다) */
export async function clearDevice(key: string): Promise<void> {
  await db.loginAttempt.deleteMany({ where: { key } });
}
