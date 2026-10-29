import { createHmac } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

// ADR 0012. 숫자는 여기 상수로 두고 tests/db/student-login.test.ts가 고정한다.
export const DEVICE_MAX_FAILURES = 5;
export const IP_MAX_FAILURES = 200;
export const WINDOW_MS = 15 * 60_000;
export const LOCK_MS = 15 * 60_000;
/** Argon2id 동시 실행 수와 대기열 길이 (ADR 0008의 메모리 한계) */
export const HASH_CONCURRENCY = 4;
export const HASH_QUEUE = 50;

export const MIN_SECRET_BYTES = 32;

/** 제한 대상 하나: 해시된 키, 한도, 감사에 남길 범위 이름 */
export type LimitTarget = { key: string; max: number; scope: string };

/**
 * login_attempts.key = HMAC-SHA256(SESSION_SECRET, "<kind>:<value>"). 원문(IP·기기 키·이메일)은 저장하지 않는다.
 * 교사 로그인(#6)은 kind를 "teacher:email" 같은 값으로 써서 같은 모듈을 쓴다.
 */
export function limitKey(kind: string, value: string): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET 환경변수가 설정되어 있지 않습니다.");
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length < MIN_SECRET_BYTES) throw new Error(`SESSION_SECRET은 ${MIN_SECRET_BYTES}바이트 이상이어야 합니다.`);
  return createHmac("sha256", bytes).update(`${kind}:${value}`).digest("hex");
}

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

/**
 * 실패 1회를 센다. 행 하나를 한 문장(INSERT ... ON CONFLICT DO UPDATE)으로 갱신해 동시 실패가 유실되지 않는다.
 * 창(15분)이 지났고 잠금도 끝났으면 카운트를 1로 되돌린다. 한도에 도달한 그 실패가 잠금을 건다.
 * 이번 실패로 새로 잠긴 대상의 범위 이름을 돌려준다.
 */
export async function recordFailure(targets: LimitTarget[], at: Date): Promise<string[]> {
  const newlyLocked: string[] = [];
  for (const target of targets) {
    const windowCutoff = new Date(at.getTime() - WINDOW_MS);
    const lockEnd = new Date(at.getTime() + LOCK_MS);
    const fresh = Prisma.sql`(login_attempts.window_started_at <= ${windowCutoff}::timestamptz
      AND (login_attempts.locked_until IS NULL OR login_attempts.locked_until <= ${at}::timestamptz))`;
    const nextCount = Prisma.sql`(CASE WHEN ${fresh} THEN 1 ELSE login_attempts.fail_count + 1 END)`;
    const rows = await db.$queryRaw<{ fail_count: number }[]>`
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
    // 행 잠금 때문에 동시 실패의 fail_count는 모두 다르다. 한도에 닿은 실패 하나만 잠금을 건 것이다.
    if (rows[0]?.fail_count === target.max) newlyLocked.push(target.scope);
  }
  return newlyLocked;
}

/** 성공한 기기의 실패 기록을 지운다 (IP 기록은 지우지 않는다: 한 학생의 성공이 반 전체의 실패를 지워선 안 된다) */
export async function clearDevice(key: string): Promise<void> {
  await db.loginAttempt.deleteMany({ where: { key } });
}
