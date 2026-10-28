import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { DB_NAME, testDbUrl } from "./test-db-url";

const root = join(import.meta.dirname, "..", "..");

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

const isWindows = process.platform === "win32";

export type TestDb = { url: string; stop: () => Promise<void> };

// 임시 PostgreSQL 16을 띄우고 마이그레이션을 적용한다. 실패해도 서버 종료와 임시 폴더 삭제를 보장한다.
// port를 주면 그 포트를 쓴다(E2E: 앱 서버가 시작할 때 주소를 알아야 하므로 고정 포트). 없으면 빈 포트.
export async function startTestDb(options: { port?: number } = {}): Promise<TestDb> {
  const dir = mkdtempSync(join(tmpdir(), "classroom-pg-"));
  let pg: EmbeddedPostgres | undefined;
  let startRequested = false;
  let url = "";

  const cleanup = async () => {
    if (pg && startRequested) await pg.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const port = options.port ?? (await freePort());
    pg = new EmbeddedPostgres({
      databaseDir: join(dir, "data"),
      port,
      user: "postgres",
      password: "password",
      persistent: false,
      // 한국어 Windows(cp949)에서는 UTF8 클러스터를 initdb 하는 도중 바이트 오류로 실패한다.
      // 그 환경에서만 클러스터를 SQL_ASCII + C 로캘로 만들고 시험용 DB만 UTF8로 만든다.
      // 그 밖의 환경(CI의 ubuntu 등)은 인코딩을 UTF8로 명시하고 로캘은 실행 환경 것을 쓴다.
      // 운영 postgres:16 이미지는 en_US.utf8이고 CI 러너는 자기 로캘이라 정렬 규칙은 다를 수 있다.
      initdbFlags: isWindows ? ["--encoding=SQL_ASCII", "--locale=C"] : ["--encoding=UTF8"],
      onLog: () => {},
      onError: () => {},
    });

    await pg.initialise();
    startRequested = true;
    await pg.start();

    if (isWindows) {
      const admin = pg.getPgClient();
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${DB_NAME} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
      } finally {
        await admin.end();
      }
    } else {
      await pg.createDatabase(DB_NAME);
    }

    url = testDbUrl(port);
    execFileSync(process.execPath, [join(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  return { url, stop: cleanup };
}
