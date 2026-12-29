import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { appDbUrl, testDbUrl } from "../../support/test-db-url";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../../support/test-secrets";
import { Harness, httpProbe, type Tracked } from "./harness";
import { assertNoClockInClientBundle } from "./client-bundle-check";
import { assertPortsFree, pickFreePort } from "./ports";
import { killTreeSync } from "./process-tree";
import { removeStandaloneEnvFiles } from "./standalone-env";

const root = join(import.meta.dirname, "..", "..", "..");
// 시계 앱이 가드를 통과해 켜졌을 때 기동 로그에 나오는 표지(src/lib/test-clock-install.ts). 기본 앱에는 나오면 안 된다.
const TEST_CLOCK_BANNER = "[TEST CLOCK ENABLED]";
const nodeBin = (...parts: string[]) => join(root, "node_modules", ...parts);

// 준비 제한 시간. 각 시계는 그 서비스를 띄운 시점에 시작한다(이전 단계가 오래 걸려도 다음 단계의 몫이 줄지 않는다).
const DB_READY_MS = 300_000; // 실측: initdb만 48초, 마이그레이션까지 약 65초. 빌드와 CPU를 나눠 쓰면 몇 배가 된다.
const BUILD_MS = 600_000; // prisma generate, next build 각각. 보통 2~3분이며, 멈춤을 끝내기 위한 상한이다.
const SERVICE_READY_MS = 60_000; // 프록시(tsx 기동 + 인증서 생성)
const APP_READY_MS = 180_000; // 앱(standalone server.js). 빌드 직후 새로 만들어진 파일의 첫 로드는 실측 12초이지만, 백신이 새 파일을 검사하는 Windows에서 60초를 넘긴 적이 있다.

export async function runToEnd(harness: Harness, name: string, args: string[]): Promise<void> {
  const proc = harness.spawn(name, process.execPath, args);
  const timer = setTimeout(() => {
    if (proc.exitCode() === undefined && proc.child.pid) killTreeSync(proc.child.pid);
  }, BUILD_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${name}이(가) 실패했습니다(종료 코드 ${code}).\n${proc.output().trim()}`);
}

// 운영 이미지(Dockerfile)와 같은 standalone 런타임을 준비한다: next build가 만든 .next/standalone에 static과 public을 복사한다(빌드가 복사해 주지 않는다).
// 이렇게 해야 파일 추적(output file tracing)이 놓친 파일이나 정적 자산 경로 문제가 운영이 아니라 E2E에서 드러난다.
export function prepareStandalone(): string {
  const standalone = join(root, ".next", "standalone");
  const server = join(standalone, "server.js");
  if (!existsSync(server)) throw new Error(".next/standalone/server.js가 없습니다. next.config의 output: standalone을 확인하세요.");
  cpSync(join(root, ".next", "static"), join(standalone, ".next", "static"), { recursive: true });
  if (existsSync(join(root, "public"))) cpSync(join(root, "public"), join(standalone, "public"), { recursive: true });
  // 빌드가 standalone에 복사한 .env 파일을 서버가 다시 읽어 환경을 채우지 못하게 한다(ADR 0025 4절: 셸·파일로 시계 변수나 운영 값이 새어 들어오지 않게). E2E의 환경은 하네스가 명시해서 준다.
  removeStandaloneEnvFiles(standalone);
  return server;
}

// 시계 프로젝트(ADR 0025 5절): 프로젝트마다 시계 앱·프록시·시계 파일을 하나씩 갖는다. key는 환경변수 이름에 쓴다(playwright.config.ts와 같은 값).
export const CLOCK_PROJECTS = [
  { name: "ipad-clock", key: "IPAD" },
  { name: "chromebook-clock", key: "CHROMEBOOK" },
] as const;

/** `--project`·`-p`로 고른 프로젝트 이름들. 비어 있으면 전부 도는 실행이다. */
function selectedProjects(playwrightArgs: string[]): string[] {
  return playwrightArgs.flatMap((arg, i) => {
    if (arg.startsWith("--project=")) return [arg.slice("--project=".length)];
    return arg === "--project" || arg === "-p" ? [playwrightArgs[i + 1] ?? ""] : [];
  });
}

/** 시계 앱을 띄울지: win32는 지원하지 않고(ADR 0025 4절), E2E_NO_CLOCK=1이거나 --project가 시계 프로젝트를 하나도 고르지 않았으면 띄우지 않는다. */
export function wantsClockApps(playwrightArgs: string[], platform: string = process.platform, env: Record<string, string | undefined> = process.env): boolean {
  if (platform === "win32" || env.E2E_NO_CLOCK === "1") return false;
  const projects = selectedProjects(playwrightArgs);
  return projects.length === 0 || projects.some((name) => name.endsWith("-clock"));
}

/**
 * CI에서는 시계 spec이 조용히 빠지면 안 된다: 전부 돌리거나 시계 프로젝트를 고른 실행이 시계 앱을 띄우지 못하면(E2E_NO_CLOCK=1, win32) 실패시킨다.
 * 기본 프로젝트만 골라 적은 실행은 통과한다. CI는 시계 프로젝트를 다른 작업으로 돌고, 모든 프로젝트가 어느 작업에 드는지는 tests/unit/e2e-ci-projects.test.ts가 지킨다.
 */
export function assertClockAppsInCi(playwrightArgs: string[], platform: string = process.platform, env: Record<string, string | undefined> = process.env): void {
  if (env.CI !== "true" || wantsClockApps(playwrightArgs, platform, env)) return;
  const projects = selectedProjects(playwrightArgs);
  if (projects.length > 0 && !projects.some((name) => name.endsWith("-clock"))) return;
  throw new Error("CI에서는 시계 프로젝트(ipad-clock·chromebook-clock)를 건너뛸 수 없다: E2E_NO_CLOCK=1을 빼고 win32가 아닌 환경에서 돌려라(ADR 0025 4절).");
}

// 시험이 실패했을 때 서버 쪽 로그(앱 오류, 프록시의 느린 응답·upstream 오류)를 함께 보여 준다.
function printTails(services: { name: string; output: () => string }[]): void {
  for (const service of services) {
    const output = service.output().trim();
    if (output !== "") console.error(`\n--- ${service.name} 출력 끝부분 ---\n${output.split("\n").slice(-40).join("\n")}`);
  }
}

// pnpm e2e의 본체. DB, 빌드, 앱, TLS 프록시를 기동해 준비를 확인한 뒤 Playwright를 돌리고, 끝나면(어떻게 끝나든) 전부 정리한다.
export async function runE2e(playwrightArgs: string[]): Promise<number> {
  assertClockAppsInCi(playwrightArgs);
  const clockApps = wantsClockApps(playwrightArgs);
  // 포트: 지정하지 않으면 실행마다 빈 포트를 고른다(같은 PC의 다른 worktree·실행과 겹치지 않는다). 지정했는데 점유돼 있으면 서버를 띄우기 전에 실패한다.
  const requested: Record<string, number> = {};
  for (const name of ["E2E_APP_PORT", "E2E_HTTPS_PORT", "E2E_DB_PORT", "E2E_FAKE_ANTHROPIC_PORT"]) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name}=${raw}은(는) 올바른 포트 번호가 아닙니다.`);
    requested[name] = port;
  }
  if (new Set(Object.values(requested)).size !== Object.keys(requested).length) throw new Error("지정한 E2E 포트가 서로 달라야 합니다.");
  await assertPortsFree(requested);
  const used = new Set(Object.values(requested));
  const choose = async (name: string): Promise<number> => {
    const port = requested[name] ?? (await pickFreePort(used));
    used.add(port);
    return port;
  };

  const harness = new Harness();
  harness.installSignalHandlers();
  try {
    // DB와 빌드는 서로 의존하지 않으므로 함께 진행한다(빌드는 DB에 접속하지 않는다). DB 포트만 먼저 고른다.
    const dbPort = await choose("E2E_DB_PORT");
    // 시험 DB 표지의 토큰(ADR 0025 4절): DB가 표에 적고, 시계 앱이 기동 때 같은 값인지 확인한다. 실행마다 새로 만든다.
    const clockToken = randomBytes(16).toString("hex");
    const db = harness.spawn("db", process.execPath, ["--import", "tsx", "tests/e2e/support/db-server.ts"], {
      env: { E2E_DB_PORT: String(dbPort), E2E_RUN_DIR: harness.runDir, ...(clockApps ? { E2E_CLOCK_DB_TOKEN: clockToken } : {}) },
    });
    await Promise.all([
      harness.waitReady("db", db, async () => db.output().includes("E2E_DB_READY"), { timeoutMs: DB_READY_MS, intervalMs: 200 }),
      (async () => {
        await runToEnd(harness, "prisma generate", [nodeBin("prisma", "build", "index.js"), "generate"]);
        await runToEnd(harness, "pdfjs 데이터 복사", ["--import", "tsx", "scripts/copy-pdfjs-data.ts"]); // pnpm build와 같은 순서(PDF.js cMap·표준 글꼴, public/pdfjs)
        await runToEnd(harness, "next build", [nodeBin("next", "dist", "bin", "next"), "build"]);
        assertNoClockInClientBundle(join(root, ".next", "static")); // 시험 시계 코드가 브라우저 번들로 새지 않았는지(ADR 0025 4절)
      })(),
    ]);

    // 앱: /api/health는 DB 쿼리까지 확인하므로 DB가 먼저 떠 있어야 하고(위), 200이면 앱과 DB의 배선이 끝난 것이다.
    // 앱 포트는 빌드가 끝난 지금, 띄우기 직전에 고른다(빌드 동안 포트를 쥐고 있지 않으므로 틈이 짧다).
    // 앱 자체의 "이번 실행의 것"임은 확인 수단을 앱에 넣지 않는다(앱에 시험 전용 라우트 금지). 대신 포트를 누가 가로챘다면 우리 서버가
    // EADDRINUSE로 곧바로 죽으므로, 준비 판정 중과 판정 후에 우리 프로세스가 살아 있는지를 본다(아래). 프록시는 시험 코드라서 토큰으로 확인한다.
    const databaseUrl = testDbUrl(dbPort);
    const appPort = await choose("E2E_APP_PORT");
    // 가짜 Anthropic 서버(이슈 #149): 앱의 ANTHROPIC_BASE_URL만 여기로 돌린다. 앱에는 시험 모드가 없다.
    const fakePort = await choose("E2E_FAKE_ANTHROPIC_PORT");
    const fake = harness.spawn("fake-anthropic", process.execPath, ["--import", "tsx", "tests/e2e/support/fake-anthropic.ts"], { env: { FAKE_ANTHROPIC_PORT: String(fakePort) } });
    await harness.waitReady("fake-anthropic", fake, async () => (await httpProbe(`http://127.0.0.1:${fakePort}/health`)).status === 200, { timeoutMs: SERVICE_READY_MS });
    const server = prepareStandalone();
    const appEnv = (port: number, extra: Record<string, string> = {}): Record<string, string> => ({
      ANTHROPIC_API_KEY: "e2e-fake-key",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${fakePort}`,
      AI_MODEL: "claude-haiku-5-5",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      DATABASE_URL: appDbUrl(dbPort),
      SESSION_SECRET: TEST_SESSION_SECRET,
      CODE_PEPPER: TEST_CODE_PEPPER,
      FILES_DIR: join(harness.runDir, "files"), // 업로드 저장소(실행이 끝나면 실행 폴더째 지워진다)
      ...extra,
    });
    // 기본 앱에는 시험 시계 변수를 주지 않는다. 셸에 있어도 harness.spawn이 상속분에서 지운다(ADR 0025 4절).
    const app = harness.spawn("app", process.execPath, [server], { env: appEnv(appPort) });
    await harness.waitReady("app", app, async () => (await httpProbe(`http://127.0.0.1:${appPort}/api/health`)).status === 200, {
      timeoutMs: APP_READY_MS,
    });
    if (app.output().includes(TEST_CLOCK_BANNER)) throw new Error("기본 앱에서 시험 시계가 켜졌습니다. 시계는 시계 앱에서만 켜져야 합니다.");

    // 시계 앱(ADR 0025 5절): 프로젝트마다 앱·프록시·시계 파일 하나. 시계 파일은 실행 폴더 안 0700 폴더에 둔다(가드가 realpath와 같은 경로를 요구하므로 실행 폴더의 realpath로 만든다).
    const clockServices: Tracked[] = [];
    const clockPorts: Record<string, string> = {};
    let clockRoot: string | undefined;
    if (clockApps) {
      clockRoot = join(realpathSync(harness.runDir), "clock");
      mkdirSync(clockRoot, { mode: 0o700 });
      for (const project of CLOCK_PROJECTS) {
        const dir = join(clockRoot, project.name);
        mkdirSync(dir, { mode: 0o700 });
        const clockAppPort = await choose(`E2E_CLOCK_APP_PORT_${project.key}`);
        const clockApp = harness.spawn(`app-${project.name}`, process.execPath, [server], {
          env: appEnv(clockAppPort, { E2E_CLOCK_FILE: join(dir, "clock.json"), E2E_CLOCK_DB_TOKEN: clockToken }),
        });
        // 가드를 통과해 켜졌다는 기동 로그가 보여야 시험을 시작한다. 가드가 거부하면 프로세스가 끝나 여기서 실패한다.
        await harness.waitReady(`app-${project.name}`, clockApp, async () => clockApp.output().includes(TEST_CLOCK_BANNER) && (await httpProbe(`http://127.0.0.1:${clockAppPort}/api/health`)).status === 200, {
          timeoutMs: APP_READY_MS,
        });
        const clockHttpsPort = await choose(`E2E_CLOCK_HTTPS_PORT_${project.key}`);
        const clockProxyToken = randomBytes(16).toString("hex");
        const clockProxy = harness.spawn(`proxy-${project.name}`, process.execPath, ["--import", "tsx", "tests/e2e/support/https-proxy.ts"], {
          env: { E2E_HTTPS_PORT: String(clockHttpsPort), E2E_APP_PORT: String(clockAppPort), E2E_RUN_TOKEN: clockProxyToken },
        });
        await harness.waitReady(
          `proxy-${project.name}`,
          clockProxy,
          async () => {
            const { status, headers } = await httpProbe(`https://localhost:${clockHttpsPort}/api/health`, { insecure: true });
            return status === 200 && headers["x-e2e-run-token"] === clockProxyToken;
          },
          { timeoutMs: SERVICE_READY_MS },
        );
        clockServices.push(clockApp, clockProxy);
        clockPorts[`E2E_CLOCK_HTTPS_PORT_${project.key}`] = String(clockHttpsPort);
      }
    }

    // 프록시: 포트가 열렸는지가 아니라 브라우저가 쓰는 경로(https://localhost, 프록시, 앱, DB) 전체가 200인지로 판정한다.
    // 하네스가 만든 무작위 토큰을 프록시가 응답 헤더로 되돌려 주므로, 같은 PC의 다른 실행·worktree가 그 포트에 띄운 프록시를 우리 것으로 착각하지 않는다.
    const httpsPort = await choose("E2E_HTTPS_PORT");
    const token = randomBytes(16).toString("hex");
    const proxy = harness.spawn("proxy", process.execPath, ["--import", "tsx", "tests/e2e/support/https-proxy.ts"], {
      env: { E2E_HTTPS_PORT: String(httpsPort), E2E_APP_PORT: String(appPort), E2E_RUN_TOKEN: token },
    });
    await harness.waitReady(
      "proxy",
      proxy,
      async () => {
        const { status, headers } = await httpProbe(`https://localhost:${httpsPort}/api/health`, { insecure: true });
        return status === 200 && headers["x-e2e-run-token"] === token;
      },
      { timeoutMs: SERVICE_READY_MS },
    );

    for (const service of [db, fake, app, proxy, ...clockServices]) {
      if (service.exitCode() !== undefined) throw new Error(`${service.name}이(가) 준비 확인 직후 종료됐습니다.\n${service.output().trim()}`);
    }

    const playwright = harness.spawn("playwright", process.execPath, [nodeBin("@playwright", "test", "cli.js"), "test", ...playwrightArgs], {
      inherit: true,
      env: {
        E2E_APP_PORT: String(appPort),
        E2E_HTTPS_PORT: String(httpsPort),
        E2E_DB_PORT: String(dbPort),
        E2E_FAKE_ANTHROPIC_PORT: String(fakePort),
        DATABASE_URL: databaseUrl,
        ...(clockRoot ? { E2E_CLOCK_DIR: clockRoot, ...clockPorts } : {}),
      },
    });
    const code = (await playwright.exited) ?? 1;
    if (code !== 0) printTails([app, proxy, ...clockServices]);
    return code;
  } finally {
    await harness.shutdown();
  }
}
