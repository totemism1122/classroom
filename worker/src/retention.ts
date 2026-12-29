import type { PgBoss } from "pg-boss";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";

// 보존 정리(ADR 0023 4절, 이슈 148·216). 10분 주기의 기존 정리(maintenance.ts)와 따로 하루 한 번 돈다:
// created_at·read_at만으로 거르는 색인이 없어 매번 표 전체를 훑기 때문이다.

export const RETENTION_QUEUE = "retention-prune";
/** 03:30 KST. tz를 빠뜨리면 pg-boss는 UTC로 읽어 수업 시간인 12:30 KST에 돈다. */
export const RETENTION_CRON = "30 3 * * *";
export const RETENTION_TZ = "Asia/Seoul";

/** 한 문장에 지우는 행 수(긴 잠금과 WAL 급증을 막는다). */
export const RETENTION_BATCH_SIZE = 5_000;
/** 한 실행에 정리 대상마다 문장을 보내는 최대 횟수(= 10만 행). 남으면 다음 날 이어서 지운다. */
export const RETENTION_MAX_BATCHES = 20;

const DAY_MS = 86_400_000;

export type RetentionTarget = {
  /** audit.prune meta의 키. */
  name: string;
  /** 이보다 오래된 행을 지운다. */
  days: number;
} & (
  | {
      table: string;
      /** 이 열들 중 가장 이른 시각으로 잰다. NULL인 열은 빼고 보며, 모두 NULL이면 지우지 않는다. */
      columns: string[];
      /** 기간 조건에 더하는 조건(없으면 생략). */
      where?: Prisma.Sql;
    }
  /** worker가 읽지 못하는 표: 소유자 함수 `(기준 시각, 묶음 크기) -> 지운 수`가 지운다(기간은 함수 안에서도 묶인다, ADR 0030). */
  | { ownerFunction: string }
  /** 인자 없는 소유자 함수: 조건과 기간이 모두 함수 안에 있고 한 번에 지운다. */
  | { staleFunction: string }
);

// 표·열·함수 이름은 아래 상수에서만 오므로 Prisma.raw로 넣어도 외부 입력이 닿지 않는다. 정리 대상을 더할 때는 이 목록에 항목 하나만 더한다.
export const RETENTION_TARGETS: readonly RetentionTarget[] = [
  { name: "audit", table: "audit_log", columns: ["created_at"], days: 365 },
  { name: "notifications", table: "notifications", columns: ["read_at"], days: 90 },
  { name: "unread_notifications", table: "notifications", columns: ["created_at"], days: 365, where: Prisma.sql`"read_at" IS NULL` },
  // 끝난 로그인(ADR 0023 4절, 0013): 만료·폐기한 지 30일. 살아 있는 행은 남는다.
  // remember의 재사용 감지는 폐기·만료가 아닌 토큰에만 하므로, 그런 행을 지워도 응답(401과 쿠키 삭제)은 같다.
  { name: "sessions", ownerFunction: "cleanup_ended_sessions", days: 30 },
  { name: "remember_tokens", ownerFunction: "cleanup_ended_remember_tokens", days: 30 },
  // 로그인 실패·횟수 제한 기록: 창을 시작한 지 90일이 지나고 잠겨 있지 않은 것.
  { name: "login_attempts", staleFunction: "cleanup_stale_login_attempts", days: 90 },
  // AI 기록(ADR 0024 5절): 메시지를 먼저, 그다음 남은 메시지가 없는 오래된 스레드. 순서가 의미를 가진다(최근 메시지가 남은 스레드는 지우지 않는다). ai_usage_daily는 대상이 아니다(예산을 되살리지 않는다).
  { name: "ai_messages", table: "ai_messages", columns: ["created_at"], days: 365 },
  {
    name: "ai_threads",
    table: "ai_threads",
    columns: ["created_at"],
    days: 365,
    where: Prisma.sql`NOT EXISTS (SELECT 1 FROM "ai_messages" m WHERE m."thread_id" = "ai_threads"."id")`,
  },
];

export type RetentionOptions = { batchSize?: number; maxBatches?: number };

/** 한 묶음을 지우고 지운 수를 돌려주는 함수. */
function batchStatement(target: RetentionTarget, cutoff: Date, batchSize: number): () => Promise<number> {
  if ("ownerFunction" in target) {
    const fn = Prisma.raw(target.ownerFunction);
    return async () => (await db.$queryRaw<{ n: number }[]>`SELECT ${fn}(${cutoff}::timestamptz, ${batchSize}::int) AS n`)[0].n;
  }
  if ("staleFunction" in target) {
    const fn = Prisma.raw(target.staleFunction);
    return async () => (await db.$queryRaw<{ n: number }[]>`SELECT ${fn}() AS n`)[0].n;
  }
  const table = Prisma.raw(`"${target.table}"`);
  // LEAST는 NULL을 무시한다.
  const columns = Prisma.raw(`LEAST(${target.columns.map((c) => `"${c}"`).join(", ")})`);
  const extra = target.where ? Prisma.sql` AND ${target.where}` : Prisma.empty;
  return () => db.$executeRaw`
    DELETE FROM ${table} WHERE id IN (
      SELECT id FROM ${table} WHERE ${columns} < ${cutoff}${extra} LIMIT ${batchSize})`;
}

/** 지운 수를 묶음마다 counts에 더한다(도중에 실패해도 그때까지의 수가 남는다). */
async function pruneTarget(target: RetentionTarget, now: Date, batchSize: number, maxBatches: number, counts: Record<string, number>): Promise<void> {
  const cutoff = new Date(now.getTime() - target.days * DAY_MS);
  const deleteBatch = batchStatement(target, cutoff, batchSize);
  for (let i = 0; i < maxBatches; i++) {
    const deleted = await deleteBatch();
    counts[target.name] += deleted;
    if (deleted < batchSize) break;
  }
}

/** 보존 기간이 지난 행을 지우고 대상 이름별 삭제 수를 돌려준다. 지운 행이 있으면 audit.prune을 하나 남긴다. 한 대상이 실패해도 나머지는 지우고, 기록한 뒤에 실패로 끝낸다. */
export async function pruneRetention(
  now: Date = new Date(),
  { batchSize = RETENTION_BATCH_SIZE, maxBatches = RETENTION_MAX_BATCHES }: RetentionOptions = {},
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const failed: string[] = [];
  for (const target of RETENTION_TARGETS) {
    counts[target.name] = 0;
    try {
      await pruneTarget(target, now, batchSize, maxBatches, counts);
    } catch (error) {
      console.error(`[worker] 보존 정리 실패(${target.name}):`, error);
      failed.push(target.name);
    }
  }
  if (Object.values(counts).some((n) => n > 0)) {
    await record({ actorType: "system", actorId: null, action: "audit.prune", meta: counts });
  }
  if (failed.length > 0) throw new Error(`보존 정리 실패: ${failed.join(", ")}`);
  return counts;
}

export async function startRetention(boss: PgBoss, { pollingIntervalSeconds = 60 }: { pollingIntervalSeconds?: number } = {}): Promise<void> {
  await boss.createQueue(RETENTION_QUEUE, { policy: "exclusive", retryLimit: 0, expireInSeconds: 1800 });
  await boss.work(RETENTION_QUEUE, { pollingIntervalSeconds }, async () => {
    const counts = await pruneRetention();
    if (Object.values(counts).some((n) => n > 0)) console.log("[worker] 보존 정리:", counts);
  });
  await boss.schedule(RETENTION_QUEUE, RETENTION_CRON, null, { tz: RETENTION_TZ });
}
