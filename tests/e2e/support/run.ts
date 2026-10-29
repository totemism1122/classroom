import { join } from "node:path";
import { testDbUrl } from "../../support/test-db-url";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../../support/test-secrets";
import { Harness, httpStatus, type Tracked } from "./harness";
import { assertPortsFree, pickFreePorts } from "./ports";

const root = join(import.meta.dirname, "..", "..", "..");
const nodeBin = (...parts: string[]) => join(root, "node_modules", ...parts);

// 준비 판정과 제한 시간. 각 단계의 시계는 그 서비스를 띄운 시점에 시작한다(이전 단계가 오래 걸려도 다음 단계의 몫이 줄지 않는다).
// 이전 구성은 Playwright webServer 둘을 차례로 기다렸는데, 프록시의 60초는 앱이 뜬 직후(콜드 스타트로 CPU가 가장 바쁜 때)부터 흘렀다.
const DB_READY_MS = 300_000; // initdb + 마이그레이션. Windows에서 느리고(initdb만 50초 안팎) 빌드와 CPU를 나눠 쓴다.
const BUILD_MS = 600_000; // prisma generate, next build 각각
const APP_READY_MS = 120_000; // next start 콜드 스타트(보통 수 초)
const PROXY_READY_MS = 60_000; // tsx 기동 + 인증서 생성(보통 수 초)

async function runToEnd(harness: Harness, name: string, args: string[], timeoutMs: number): Promise<void> {
  const proc = harness.spawn(name, process.execPath, args);
  const timer = setTimeout(() => proc.child.kill(), timeoutMs);
  const code = await proc.exited;
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${name}이(가) 실패했습니다(종료 코드 ${code}).\n${proc.output().trim()}`);
}

function printTails(services: Tracked[]): void {
  for (const service of services) {
    const output = service.output().trim();
    if (output !== "") console.error(`\n--- ${service.name} 출력 끝부분 ---\n${output.split("\n").slice(-40).join("\n")}`);
  }
}

// pnpm e2e의 본체. 포트를 고르고 DB, 빌드, 앱, TLS 프록시를 기동해 준비를 확인한 뒤 Playwright를 돌리고, 끝나면(어떻게 끝나든) 전부 정리한다.
export async function runE2e(playwrightArgs: string[]): Promise<number> {
  // 포트: 지정하지 않으면 실행마다 빈 포트를 고른다(같은 PC의 다른 worktree·실행과 겹치지 않는다). 지정했는데 점유돼 있으면 서버를 띄우기 전에 실패한다.
  const names = ["E2E_APP_PORT", "E2E_HTTPS_PORT", "E2E_DB_PORT"] as const;
  const requested: Record<string, number> = {};
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name}=${raw}은(는) 올바른 포트 번호가 아닙니다.`);
    requested[name] = port;
  }
  await assertPortsFree(requested);
  const picked = await pickFreePorts(names.length);
  const [appPort, httpsPort, dbPort] = names.map((name, i) => requested[name] ?? picked[i]);
  if (new Set([appPort, httpsPort, dbPort]).size !== 3) throw new Error(`E2E 포트가 서로 달라야 합니다: app=${appPort} https=${httpsPort} db=${dbPort}`);

  const harness = await Harness.create();
  harness.installSignalHandlers();
  try {
    // DB와 빌드는 서로 의존하지 않으므로 함께 진행한다(빌드는 DB에 접속하지 않는다).
    const db = harness.spawn("db", process.execPath, ["--import", "tsx", "tests/e2e/support/db-server.ts"], {
      env: { E2E_DB_PORT: String(dbPort), E2E_RUN_DIR: harness.runDir },
    });
    await Promise.all([
      harness.waitReady("db", db, async () => db.output().includes("E2E_DB_READY"), { timeoutMs: DB_READY_MS, intervalMs: 200 }),
      (async () => {
        await runToEnd(harness, "prisma generate", [nodeBin("prisma", "build", "index.js"), "generate"], BUILD_MS);
        await runToEnd(harness, "next build", [nodeBin("next", "dist", "bin", "next"), "build"], BUILD_MS);
      })(),
    ]);

    // 앱: /api/health는 DB 쿼리까지 확인하므로 DB가 먼저 떠 있어야 하고(위), 200이면 앱과 DB의 배선이 끝난 것이다.
    const databaseUrl = testDbUrl(dbPort);
    const app = harness.spawn("app", process.execPath, [nodeBin("next", "dist", "bin", "next"), "start", "-p", String(appPort), "-H", "127.0.0.1"], {
      env: {
        PORT: String(appPort),
        DATABASE_URL: databaseUrl,
        SESSION_SECRET: TEST_SESSION_SECRET,
        CODE_PEPPER: TEST_CODE_PEPPER,
        TOTP_ENC_KEY: TEST_TOTP_ENC_KEY,
      },
    });
    await harness.waitReady("app", app, async () => (await httpStatus(`http://127.0.0.1:${appPort}/api/health`)) === 200, { timeoutMs: APP_READY_MS });

    // 프록시: 포트가 열렸는지가 아니라 브라우저가 쓰는 경로(https://localhost, 프록시, 앱, DB) 전체가 200인지로 판정한다.
    const proxy = harness.spawn("proxy", process.execPath, ["--import", "tsx", "tests/e2e/support/https-proxy.ts"], {
      env: { E2E_HTTPS_PORT: String(httpsPort), E2E_APP_PORT: String(appPort) },
    });
    await harness.waitReady("proxy", proxy, async () => (await httpStatus(`https://localhost:${httpsPort}/api/health`, { insecure: true })) === 200, {
      timeoutMs: PROXY_READY_MS,
    });

    // 판정이 통과한 뒤에도 우리 프로세스가 살아 있는지 확인한다(포트를 가로챈 남의 서버를 보고 통과한 경우를 거른다).
    for (const service of [db, app, proxy]) {
      if (service.exitCode() !== undefined) throw new Error(`${service.name}이(가) 준비 확인 직후 종료됐습니다.\n${service.output().trim()}`);
    }

    const playwright = harness.spawn("playwright", process.execPath, [nodeBin("@playwright", "test", "cli.js"), "test", ...playwrightArgs], {
      inherit: true,
      env: {
        E2E_APP_PORT: String(appPort),
        E2E_HTTPS_PORT: String(httpsPort),
        E2E_DB_PORT: String(dbPort),
        DATABASE_URL: databaseUrl,
      },
    });
    const code = (await playwright.exited) ?? 1;
    if (code !== 0) printTails([app, proxy]);
    return code;
  } finally {
    harness.dispose();
  }
}
