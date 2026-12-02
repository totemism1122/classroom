import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { parseEnv } from "node:util";
import { Harness, httpProbe } from "../tests/e2e/support/harness";
import { assertPortsFree, pickFreePort } from "../tests/e2e/support/ports";
import { prepareStandalone, runToEnd } from "../tests/e2e/support/run";
import { removeStandaloneEnvFiles } from "../tests/e2e/support/standalone-env";

// 실기기 확인 장치(docs/gate-2-device-check.md). docker·PostgreSQL 설치 없이 이 PC 한 대에서
// 임시 DB → 시드 → 운영과 같은 standalone 앱 → LAN에서 접속할 수 있는 HTTPS 프록시를 띄우고, 접속 주소와 교사 계정을 출력한다.
// 세션 쿠키가 Secure(__Host-)이므로 http://LAN주소로는 로그인되지 않는다(ADR 0011). 그래서 E2E와 같은 TLS 프록시를 LAN 주소를 담은 자체 서명 인증서로 띄운다.
// 끝나면(Ctrl+C) DB·앱·프록시·업로드 파일·학생 코드 파일(seed-codes.json)이 모두 지워진다. 시드는 켤 때마다 새로 돌아 학생 코드도 새로 발급된다.
// 사용: node --import tsx scripts/device-rig.ts [--skip-build] [--port=8443]   (--skip-build: 이미 만든 .next/standalone을 그대로 쓴다)
// 시드 링크는 SEED_YOUTUBE_URL 등 환경변수(또는 저장소 .env의 같은 이름)로 바꾼다(scripts/seed-links.ts).
// 같은 LAN의 다른 기기가 접속하는 장치이므로 자식 프로세스에는 필요한 환경변수만 넘긴다: OS 기본 변수와 SEED_*_URL뿐이다.
// 루트 .env는 SEED_*_URL만 읽는다(ANTHROPIC_API_KEY 같은 실제 키가 임시 앱에 닿지 않게). 앱이 쓰는 비밀 값은 아래에서 새로 만든다.
// next build가 루트 .env를 .next/standalone/에 복사하고 standalone server.js가 그것을 다시 읽으므로(--skip-build여도 이전 빌드의 복사본이 남는다),
// 앱을 띄우기 직전에 .next/standalone의 .env·.env.*를 지운다(removeStandaloneEnvFiles).

const root = join(import.meta.dirname, "..");

// ---- 환경 정리: 허용한 변수만 남긴다. Harness는 process.env를 자식에게 물려주므로 여기서 걸러 둔다. ----
const OS_ENV = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|userdomain|computername|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|programw6432|commonprogramfiles|commonprogramfiles\(x86\)|commonprogramw6432|allusersprofile|public|os|number_of_processors|processor_\w+|lang|lc_all|tz|shell|term|sessionname|logonserver|driverdata)$/i;
const SEED_LINK_ENV = /^SEED_[A-Z_]+_URL$/;
const fromDotEnv = existsSync(join(root, ".env")) ? parseEnv(readFileSync(join(root, ".env"), "utf8")) : {};
for (const name of Object.keys(process.env)) if (!OS_ENV.test(name) && !SEED_LINK_ENV.test(name)) delete process.env[name];
for (const [name, value] of Object.entries(fromDotEnv)) if (SEED_LINK_ENV.test(name) && process.env[name] === undefined && value !== undefined) process.env[name] = value;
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
// Ctrl+C 등으로 끝내는 중이면 서비스가 죽는 것은 정상이다. Harness의 신호 처리기가 정리를 끝내고 130 등의 코드로 나가므로 이 흐름은 거기서 비켜선다(같은 신호 이벤트에서 이 처리기가 먼저 동기로 표시한다).
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, () => (stopping = true));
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
  };
  const filesDir = join(harness.runDir, "files");
  const teacherPassword = randomBytes(9).toString("base64url");

  // 시드 먼저: 앱이 뜨기 전에 DB를 채워 둔다. 시드 링크 환경변수(SEED_*_URL)는 위에서 걸러 둔 이 프로세스의 환경에서 이어받는다. 코드 파일은 실행 폴더에 두어 종료할 때 함께 지워진다.
  const seed = harness.spawn("seed", process.execPath, ["--import", "tsx", "scripts/seed.ts"], {
    env: { DATABASE_URL: databaseUrl, FILES_DIR: filesDir, SEED_TEACHER_PASSWORD: teacherPassword, SEED_CODES_PATH: join(harness.runDir, "seed-codes.json"), ...secrets },
  });
  const seedCode = await seed.exited;
  console.log(seed.output().trim());
  if (seedCode !== 0) throw new Error(`시드가 실패했습니다(종료 코드 ${seedCode}).`);

  const appPort = await pickFreePort(new Set([httpsPort, dbPort]));
  const standaloneServer = prepareStandalone();
  removeStandaloneEnvFiles(dirname(standaloneServer));
  const app = harness.spawn("app", process.execPath, [standaloneServer], {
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
  console.log("이메일과 비밀번호만으로 로그인됩니다(시드 교사는 비밀번호 교체 화면이 나오지 않습니다).");
  console.log("학생 코드: 위 시드 출력의 표(강좌별 번호·코드). 끝나면 코드 파일도 지워지므로 필요하면 표를 따로 적어 두세요.");
  // 시트 시나리오(교사 1의 1반): 시드가 낸 경로 줄로 바로 열 수 있는 주소를 만든다. 학생 화면은 학생 코드로 로그인한 뒤에, 교사 화면은 교사 로그인 뒤에 열린다.
  // 학생 번호별 상태는 위 시드 출력의 "[시트 상태]" 줄에 있다(예: 수행평가 01번 채점 완료, 04번 제출, 08번 임시저장).
  const origin = `https://${lanAddresses[0]}:${httpsPort}`;
  const sheetLinks = [...seed.output().matchAll(/^\[시트 경로\] (.+) \| 학생 (\S+) \| 교사 (\S+)$/gm)];
  if (sheetLinks.length > 0) console.log("\n시트 시나리오 주소(교사 1의 1반):");
  for (const [, title, student, teacher] of sheetLinks) {
    console.log(`- ${title}`);
    console.log(`    학생: ${student === "-" ? "(학생에게 보이지 않는 관찰기록 표)" : `${origin}${student}`}`);
    console.log(`    교사: ${origin}${teacher}`);
  }
  console.log("CSP 위반이 생기면 이 터미널에 \"CSP 위반 ...\" 줄이 나옵니다(아무 줄도 없으면 위반 0).");
  console.log("끝내려면 Ctrl+C. 끝나면 DB와 업로드 파일이 모두 사라집니다.");

  // 어느 서비스든 죽으면 알리고 끝낸다.
  await Promise.race([db.exited, app.exited, proxy.exited]);
  if (stopping) await new Promise(() => {}); // 신호 처리기가 정리를 마치고 종료 코드와 함께 프로세스를 끝낸다
  console.error("서비스가 예상보다 일찍 종료되었습니다.");
  process.exitCode = 1;
} catch (error) {
  console.error(`\n장치 오류: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await harness.shutdown();
}
process.exit();
