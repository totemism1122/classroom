import { execFileSync } from "node:child_process";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { startTestDb } from "../../support/test-db";
import { TEST_APP_DB_PASSWORD, TEST_WORKER_DB_PASSWORD } from "../../support/test-secrets";

// E2E용 임시 PostgreSQL을 별도 프로세스로 띄운다(scripts/e2e.ts가 소유).
// 하네스 프로세스 안에서 embedded-postgres를 쓰면 그쪽의 종료 훅이 하네스의 정리와 얽히므로,
// DB는 자기 프로세스 트리(이 프로세스 → postgres)로 두어 하네스가 트리째 끝낼 수 있게 한다.
const port = Number(process.env.E2E_DB_PORT);
const baseDir = process.env.E2E_RUN_DIR;
if (!Number.isInteger(port) || !baseDir) throw new Error("E2E_DB_PORT와 E2E_RUN_DIR가 필요합니다. scripts/e2e.ts가 넘겨 줍니다.");

const db = await startTestDb({ port, baseDir });
// 앱 서버는 운영과 같이 app 계정으로 접속한다(ADR 0030): app이 DML 밖의 것을 쓰면 E2E에서 드러난다. 준비·seed는 소유자 주소를 그대로 쓴다.
execFileSync(process.execPath, ["--import", "tsx", "scripts/db-roles.ts"], {
  env: { ...process.env, DATABASE_URL: db.url, APP_DB_PASSWORD: TEST_APP_DB_PASSWORD, WORKER_DB_PASSWORD: TEST_WORKER_DB_PASSWORD },
  stdio: "inherit",
});

// 시험 DB 표지(ADR 0025 4절): 시험 시계를 켠 앱은 기동 때 이 표의 토큰이 하네스가 준 토큰과 같은지 본다. 마이그레이션·스키마에는 없고(이 임시 DB에만 생긴다),
// 운영 DB에는 어떤 경로로도 생기지 않는다. 토큰은 실행마다 새로 만든 값이다.
const token = process.env.E2E_CLOCK_DB_TOKEN;
if (token) {
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }) });
  try {
    await client.$executeRawUnsafe("CREATE TABLE e2e_clock_marker (token text PRIMARY KEY)");
    await client.$executeRawUnsafe("INSERT INTO e2e_clock_marker (token) VALUES ($1)", token);
  } finally {
    await client.$disconnect();
  }
}
console.log(`E2E_DB_READY ${db.url}`);

// POSIX에서는 SIGTERM으로 정상 종료한다. Windows는 신호가 없어 하네스가 트리를 강제 종료하고 실행 폴더를 지운다.
const stop = () => {
  void db.stop().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
