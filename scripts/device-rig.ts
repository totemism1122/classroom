import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { Harness, httpProbe } from "../tests/e2e/support/harness";
import { assertPortsFree, pickFreePort } from "../tests/e2e/support/ports";
import { prepareStandalone, runToEnd } from "../tests/e2e/support/run";

// 실기기 확인 장치(docs/gate-2-device-check.md). docker·PostgreSQL 설치 없이 이 PC 한 대에서
// 임시 DB → 시드 → 운영과 같은 standalone 앱 → LAN에서 접속할 수 있는 HTTPS 프록시를 띄우고, 접속 주소와 교사 계정을 출력한다.
// 세션 쿠키가 Secure(__Host-)이므로 http://LAN주소로는 로그인되지 않는다(ADR 0011). 그래서 E2E와 같은 TLS 프록시를 LAN 주소를 담은 자체 서명 인증서로 띄운다.
// 끝나면(Ctrl+C) DB·앱·프록시·업로드 파일이 모두 지워진다. 시드는 켤 때마다 새로 돌아 학생 코드도 새로 발급된다.
// 사용: node --import tsx scripts/device-rig.ts [--skip-build] [--port=8443]   (--skip-build: 이미 만든 .next/standalone을 그대로 쓴다)
// 시드 링크는 SEED_YOUTUBE_URL 등 환경변수로 바꾼다(scripts/seed-links.ts).

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const portArg = args.find((arg) => arg.startsWith("--port="));
const httpsPort = portArg ? Number(portArg.slice("--port=".length)) : 8443;
if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw new Error(`${portArg}은(는) 올바른 포트 번호가 아닙니다.`);

const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined && entry.family === "IPv4" && !entry.internal)
  .map((entry) => entry.address);
if (lanAddresses.length === 0) throw new Error("LAN IPv4 주소를 찾지 못했습니다. 와이파이나 유선망에 연결했는지 확인하세요.");

await assertPortsFree({ HTTPS_PORT: httpsPort });
const harness = new Harness();
harness.installSignalHandlers();
try {
  const dbPort = await pickFreePort(new Set([httpsPort]));
  const db = harness.spawn("db", process.execPath, ["--import", "tsx", "tests/e2e/support/db-server.ts"], {
    env: { E2E_DB_PORT: String(dbPort), E2E_RUN_DIR: harness.runDir },
  });
  console.log(skipBuild ? "임시 DB를 만드는 중입니다..." : "임시 DB를 만들고 앱을 빌드하는 중입니다(몇 분 걸립니다)...");
  await Promise.all([
    harness.waitReady("db", db, async () => db.output().includes("E2E_DB_READY"), { timeoutMs: 300_000, intervalMs: 200 }),
    skipBuild
      ? Promise.resolve()
      : (async () => {
          await runToEnd(harness, "prisma generate", [join(root, "node_modules", "prisma", "build", "index.js"), "generate"]);
          await runToEnd(harness, "pdfjs 데이터 복사", ["--import", "tsx", "scripts/copy-pdfjs-data.ts"]);
          await runToEnd(harness, "next build", [join(root, "node_modules", "next", "dist", "bin", "next"), "build"]);
        })(),
  ]);

  const databaseUrl = `postgresql://postgres:password@127.0.0.1:${dbPort}/classroom_test`;
  const secrets = {
    SESSION_SECRET: randomBytes(32).toString("base64url"),
    CODE_PEPPER: randomBytes(32).toString("base64url"),
    TOTP_ENC_KEY: randomBytes(32).toString("base64"),
  };
  const filesDir = join(harness.runDir, "files");
  const teacherPassword = randomBytes(9).toString("base64url");

  // 시드 먼저: 앱이 뜨기 전에 DB를 채워 둔다. 시드 링크 환경변수(SEED_*_URL)는 이 프로세스의 환경에서 그대로 이어받는다.
  const seed = harness.spawn("seed", process.execPath, ["--import", "tsx", "scripts/seed.ts"], {
    env: { DATABASE_URL: databaseUrl, FILES_DIR: filesDir, SEED_TEACHER_PASSWORD: teacherPassword, ...secrets },
  });
  const seedCode = await seed.exited;
  console.log(seed.output().trim());
  if (seedCode !== 0) throw new Error(`시드가 실패했습니다(종료 코드 ${seedCode}).`);

  const appPort = await pickFreePort(new Set([httpsPort, dbPort]));
  const app = harness.spawn("app", process.execPath, [prepareStandalone()], {
    env: { PORT: String(appPort), HOSTNAME: "127.0.0.1", DATABASE_URL: databaseUrl, FILES_DIR: filesDir, ...secrets },
  });
  await harness.waitReady("app", app, async () => (await httpProbe(`http://127.0.0.1:${appPort}/api/health`)).status === 200, { timeoutMs: 180_000 });

  const token = randomBytes(16).toString("hex");
  const proxy = harness.spawn("proxy", process.execPath, ["--import", "tsx", "tests/e2e/support/https-proxy.ts"], {
    env: { E2E_HTTPS_PORT: String(httpsPort), E2E_APP_PORT: String(appPort), E2E_RUN_TOKEN: token, E2E_PROXY_EXTRA_IPS: lanAddresses.join(","), E2E_PROXY_CSP_REPORT: "1" },
  });
  // 기기가 보내는 CSP 위반 보고를 이 터미널에 바로 보여 준다(원격 디버깅이 없어도 securitypolicyviolation을 본다).
  proxy.child.stdout?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line.startsWith("CSP 위반")) console.log(line);
  });
  await harness.waitReady(
    "proxy",
    proxy,
    async () => {
      const { status, headers } = await httpProbe(`https://localhost:${httpsPort}/api/health`, { insecure: true });
      return status === 200 && headers["x-e2e-run-token"] === token;
    },
    { timeoutMs: 60_000 },
  );

  console.log("\n==== 실기기 확인 장치 준비 완료 ====");
  for (const address of lanAddresses) console.log(`기기에서 열 주소: https://${address}:${httpsPort}/   (인증서 경고는 "계속"으로 넘깁니다)`);
  console.log(`교사: teacher@example.test (owner), teacher2@example.test, 비밀번호(이번 실행에서만 유효): ${teacherPassword}`);
  console.log("처음 로그인하면 인증 앱(TOTP) 등록 화면이 나옵니다. 교사마다 따로 등록합니다.");
  console.log("학생 코드: 위 시드 출력의 표(강좌별 번호·코드). 파일 .seed-codes.json에도 있습니다.");
  console.log("CSP 위반이 생기면 이 터미널에 \"CSP 위반 ...\" 줄이 나옵니다(아무 줄도 없으면 위반 0).");
  console.log("끝내려면 Ctrl+C. 끝나면 DB와 업로드 파일이 모두 사라집니다.");

  // 어느 서비스든 죽으면 알리고 끝낸다.
  await Promise.race([db.exited, app.exited, proxy.exited]);
  console.error("서비스가 종료되었습니다.");
  process.exitCode = 1;
} catch (error) {
  console.error(`
장치 오류: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await harness.shutdown();
}
process.exit();
