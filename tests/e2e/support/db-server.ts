import { startTestDb } from "../../support/test-db";

// E2E용 임시 PostgreSQL을 별도 프로세스로 띄운다(scripts/e2e.ts가 소유).
// 하네스 프로세스 안에서 embedded-postgres를 쓰면 그쪽의 종료 훅이 하네스의 정리와 얽히므로,
// DB는 자기 프로세스 트리(이 프로세스 → postgres)로 두어 하네스가 트리째 끝낼 수 있게 한다.
const port = Number(process.env.E2E_DB_PORT);
const baseDir = process.env.E2E_RUN_DIR;
if (!Number.isInteger(port) || !baseDir) throw new Error("E2E_DB_PORT와 E2E_RUN_DIR가 필요합니다. scripts/e2e.ts가 넘겨 줍니다.");

const db = await startTestDb({ port, baseDir });
console.log(`E2E_DB_READY ${db.url}`);

// POSIX에서는 SIGTERM으로 정상 종료한다. Windows는 신호가 없어 하네스가 트리를 강제 종료하고 실행 폴더를 지운다.
const stop = () => {
  void db.stop().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
