import { db } from "@/lib/db";
import { missingWorkerPrivileges } from "@/lib/db-roles";
import { backfillRenders } from "@/modules/problems/render-backfill";
import { clearExchange, createConverter } from "./exchange.ts";
import { createWorkerBoss, startWorker } from "./queue";

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL이 설정되지 않았습니다.");
  }

  // 권한이 빠진 채(복원 뒤 db-roles를 안 돌린 경우 등) 돌면 정리·변환이 조용히 멈춘다. 여기서 확인하고 끝낸다(ADR 0030).
  const missing = await missingWorkerPrivileges(db);
  if (missing.length > 0) {
    throw new Error(`DB 권한이 없습니다(\`docker compose run --rm --build migrate\`를 실행하세요. 개발은 \`pnpm db:migrate\`): ${missing.join(", ")}`);
  }

  const converter = createConverter(process.env);
  if (process.env.CONVERTER_DIR) await clearExchange(process.env.CONVERTER_DIR); // 이전 실행이 남긴 작업(ADR 0032)

  const boss = createWorkerBoss(connectionString);
  boss.on("error", (err) => console.error("[worker] pg-boss 오류:", err));

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${signal} 수신, 종료합니다.`);
    try {
      await boss.stop({ graceful: true });
      process.exit(0);
    } catch (err) {
      console.error("[worker] 종료 중 오류:", err);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await boss.start();
  await startWorker(boss, { converter });
  console.log("worker ready");

  // 마크다운 렌더 결과 백필(ADR 0020 6절): 마이그레이션·렌더러 버전 변경 뒤 캐시가 없는 문항·자료를 채운다. 기다리지 않는다(변환 작업과 따로 돈다).
  void backfillRenders().then(
    (done) => console.log(`[worker] 렌더 백필: 문항 ${done.problems}·자료 ${done.materials}개, 실패 ${done.failed}`),
    (err) => console.error("[worker] 렌더 백필 실패:", err instanceof Error ? err.message : err),
  );
}

main().catch((err) => {
  console.error("[worker] 시작 실패:", err instanceof Error ? err.message : err);
  process.exit(1);
});
