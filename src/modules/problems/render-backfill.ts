import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { RENDER_VERSION } from "./render";
import { ensureProblemRendered, RENDERABLE_SELECT, renderStaleMaterial } from "./render-cache";

// 렌더 결과 백필(ADR 0020 6절): render_version이 현재 버전이 아닌 문항·자료를 렌더해 저장해 둔다.
// 마이그레이션 직후(열만 더해져 모든 행이 0이다)와 렌더러 규칙을 바꿔 RENDER_VERSION을 올린 뒤에 돈다. worker가 시작할 때 한 번 부른다(worker/src/index.ts).
// 읽기 경로의 지연 채움이 안전망이라 이 작업이 늦거나 실패해도 서비스는 동작하고, 이 작업은 그 첫 렌더 비용을 읽는 요청이 아니라 여기서 치르게 한다.
// 이 모듈은 render-cache만 가져온다(worker 컨테이너가 교사 서비스·auth 모듈 전체를 적재하지 않는다). 한 행씩 차례로 렌더한다(풀의 대기열을 채워 사용자의 저장 요청을 밀어내지 않는다). 풀이 가득 차면(503) 잠깐 쉬고 다시 시도한다.

const BATCH = 100;
const BUSY_RETRIES = 5;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withBusyRetry(work: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await work();
      return;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 503) || attempt >= BUSY_RETRIES) throw error;
      await sleep(1_000);
    }
  }
}

export type BackfillResult = { problems: number; materials: number; failed: number };

/** 캐시가 없는 문항·자료를 모두 렌더해 쓴다. 한 행이 실패해도 나머지는 계속하고(실패는 세어 돌려주고 로그에 남긴다, 그 행은 읽을 때 채워진다), 다음 실행이 다시 시도한다. */
export async function backfillRenders(): Promise<BackfillResult> {
  const result: BackfillResult = { problems: 0, materials: 0, failed: 0 };
  const stale = { renderVersion: { not: RENDER_VERSION } };

  for (let after: string | undefined; ; ) {
    const rows = await db.problem.findMany({ where: { ...stale, ...(after ? { id: { gt: after } } : {}) }, select: RENDERABLE_SELECT, orderBy: { id: "asc" }, take: BATCH });
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        await withBusyRetry(() => ensureProblemRendered(row));
        result.problems++;
      } catch (error) {
        result.failed++;
        console.error("[backfill] 문항 렌더 실패", row.id, error);
      }
    }
    after = rows.at(-1)!.id;
  }

  for (let after: string | undefined; ; ) {
    const rows = await db.material.findMany({ where: { ...stale, ...(after ? { id: { gt: after } } : {}) }, select: { id: true }, orderBy: { id: "asc" }, take: BATCH });
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        await withBusyRetry(() => renderStaleMaterial(row.id));
        result.materials++;
      } catch (error) {
        result.failed++;
        console.error("[backfill] 자료 렌더 실패", row.id, error);
      }
    }
    after = rows.at(-1)!.id;
  }
  return result;
}
