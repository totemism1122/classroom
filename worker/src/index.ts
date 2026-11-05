import { PgBoss } from "pg-boss";
import { CONVERT_TIMEOUT_MS } from "./convert-job";
import { startWorker } from "./queue";
import { sofficeConverter } from "./soffice";

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL이 설정되지 않았습니다.");
  }

  const boss = new PgBoss(connectionString);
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
  await startWorker(boss, { converter: sofficeConverter({ timeoutMs: CONVERT_TIMEOUT_MS }) });
  console.log("worker ready");
}

main().catch((err) => {
  console.error("[worker] 시작 실패:", err instanceof Error ? err.message : err);
  process.exit(1);
});
