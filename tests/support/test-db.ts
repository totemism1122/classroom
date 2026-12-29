import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type EmbeddedPostgres from "embedded-postgres";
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

// embedded-postgres는 import될 때 async-exit-hook으로 종료 훅을 등록한다. beforeExit 훅이 process.exit(0)을 불러
// vitest·Playwright가 정해 둔 process.exitCode(실패=1)를 덮어쓴다(이슈 #21). beforeExit만 떼면 exit 이벤트가 먼저
// 훅을 done 콜백 없이 불러 TypeError로 죽으므로 beforeExit·exit 훅을 함께 뗀다. 임시 PG는 startTestDb의 cleanup이
// 직접 멈추고, 중단 신호(SIGINT·SIGTERM 등)용 훅은 그대로 둔다.
// 정적 import는 호이스팅돼 이 전후를 비교할 수 없으므로 동적 import를 쓴다.
// tests/unit/exit-code.test.ts가 실패하는 db 테스트의 종료 코드가 0이 아님을 지켜본다.
async function loadEmbeddedPostgres(): Promise<typeof EmbeddedPostgres> {
  const beforeExitBefore = new Set(process.listeners("beforeExit"));
  const exitBefore = new Set(process.listeners("exit"));
  const { default: Ctor } = await import("embedded-postgres");
  for (const listener of process.listeners("beforeExit")) {
    if (!beforeExitBefore.has(listener)) process.removeListener("beforeExit", listener);
  }
  for (const listener of process.listeners("exit")) {
    if (!exitBefore.has(listener)) process.removeListener("exit", listener);
  }
  return Ctor;
}

export type TestDb = { url: string; stop: () => Promise<void> };

// 임시 PostgreSQL 16을 띄우고 마이그레이션(Prisma·pg-boss)을 적용한다. 실패해도 서버 종료와 임시 폴더 삭제를 보장한다.
// port를 주면 그 포트를 쓴다(E2E: 앱 서버가 시작할 때 주소를 알아야 하므로 scripts/e2e.ts가 미리 골라 준다). 없으면 빈 포트.
// baseDir를 주면 임시 데이터 폴더를 그 아래에 만든다(E2E: 실행 폴더 하나로 묶어 강제 종료 때도 한 번에 지우려고).
export async function startTestDb(options: { port?: number; baseDir?: string } = {}): Promise<TestDb> {
  const dir = mkdtempSync(join(options.baseDir ?? tmpdir(), "classroom-pg-"));
  let pg: EmbeddedPostgres | undefined;
  let startRequested = false;
  let url = "";

  const cleanup = async () => {
    if (pg && startRequested) await pg.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const port = options.port ?? (await freePort());
    const Postgres = await loadEmbeddedPostgres();
    pg = new Postgres({
      databaseDir: join(dir, "data"),
      port,
      user: "postgres",
      password: "password",
      persistent: false,
      // 시험용 DB에는 autovacuum이 필요 없다. 끄면 autovacuum worker(--forkavworker)가 주기적으로 새로 뜨지 않으므로,
      // Windows에서 강제 종료(taskkill /T)와 겹쳐 고아로 남는 경우가 없어진다(이슈 #17에서 실측으로 한 번 남았다).
      // timezone=UTC: 운영 db 컨테이너(TZ 없음)·CI와 같게 한다. Prisma의 pg 어댑터는 시각을 시간대 표시 없는 UTC로 보내므로,
      // 개발 PC의 시간대를 따르면 저장한 시각이 DB의 now()와 그만큼 어긋난다(ADR 0030의 첨부 정리 함수가 now()와 비교한다).
      postgresFlags: ["-c", "autovacuum=off", "-c", "timezone=UTC"],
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
    // app·worker의 pg-boss는 스키마를 만들지 않는다(ADR 0030): 배포와 같이 소유자로 만든다.
    execFileSync(process.execPath, ["--import", "tsx", join(root, "scripts", "pgboss-migrate.ts")], {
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
