import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

const root = join(import.meta.dirname, "..", "..");
const DB_NAME = "classroom_test";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

// 임시 PostgreSQL 16을 띄우고 마이그레이션을 적용한다. 로컬(Windows)과 CI(ubuntu)가 같은 경로를 쓴다.
export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "classroom-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({
    databaseDir: join(dir, "data"),
    port,
    user: "postgres",
    password: "password",
    persistent: false,
    // 한국어 Windows(cp949)에서는 initdb 후반 단계가 UTF8 클러스터 생성 중 바이트 오류로 실패한다.
    // 클러스터는 SQL_ASCII로 만들고, 시험용 DB만 UTF8로 만든다(아래 createTestDatabase).
    initdbFlags: ["--encoding=SQL_ASCII", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });

  await pg.initialise();
  await pg.start();

  const admin = pg.getPgClient();
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
  } finally {
    await admin.end();
  }

  const url = `postgresql://postgres:password@127.0.0.1:${port}/${DB_NAME}`;
  process.env.DATABASE_URL = url;

  try {
    execFileSync(process.execPath, [join(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",
    });
  } catch (error) {
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  return async () => {
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
  };
}
