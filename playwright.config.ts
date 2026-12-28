import { defineConfig, devices } from "@playwright/test";

// ADR 0011: Secure 쿠키를 끄지 않기 위해 E2E는 https로 돌린다.
// 시험 전용 TLS 프록시(tests/e2e/support/https-proxy.ts)가 next start(http) 앞에서 TLS를 끝낸다. 운영의 Caddy와 같은 구성이다.
//
// DB·앱·프록시의 기동·준비 확인·정리와 포트 선택은 이 설정이 아니라 scripts/e2e.ts(pnpm e2e)가 맡는다(이슈 #17).
// 설정은 워커마다 다시 평가되므로 빈 포트를 여기서 고르면 워커마다 값이 달라진다. 그래서 포트는 환경변수로만 받는다.
// Playwright webServer와 reuseExistingServer를 쓰지 않는 것도 같은 이유다: 이전 실행이나 다른 worktree가 남긴 서버를 재사용하지 않는다.
const httpsPort = process.env.E2E_HTTPS_PORT;
if (!httpsPort) {
  throw new Error("E2E_HTTPS_PORT가 없습니다. E2E는 `pnpm e2e`로 실행하세요(포트·DB·서버는 scripts/e2e.ts가 준비합니다).");
}

// 서버 시계를 옮겨야 하는 spec은 이 이름으로 끝나고 시계 프로젝트에서만 돈다.
const CLOCK_SPECS = /\.clock\.spec\.ts$/;

const workerCount = Number(process.env.E2E_WORKERS ?? 2);
if (!Number.isInteger(workerCount) || workerCount < 1) throw new Error(`E2E_WORKERS=${process.env.E2E_WORKERS}은(는) 1 이상의 정수여야 합니다.`);

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/support/global-setup.ts",
  fullyParallel: true,
  // 기본 2개, E2E_WORKERS로 바꿀 수 있다(이슈 #17). Playwright 기본값은 논리 코어의 절반이라 PC마다 다르고(4코어 8스레드에서 4개),
  // WebKit 워커가 많으면 서로와 앱·DB를 자원으로 다투어 시험당 30초 제한을 넘긴다. 2는 CI 러너(vCPU 4)의 기본값과 같다.
  workers: workerCount,
  // expect 재시도 대기: 로그인(Argon2id)·서버 렌더 뒤 화면 변화를 기다리는 단언이 부하가 큰 PC의 WebKit에서 기본 5초를 넘기곤 한다.
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `https://localhost:${httpsPort}`,
    ignoreHTTPSErrors: true, // 프록시 인증서는 실행 때마다 만드는 자체 서명이다
    // 실패한 시도의 trace를 남긴다. 재시도로 통과한 시험도 첫 시도의 trace가 test-results에 남는다(이슈 #78).
    // 예전의 on-first-retry는 재시도(통과한 쪽)만 기록해, 간헐 실패의 실패 순간이 어디에도 남지 않았다.
    trace: "retain-on-failure",
  },
  projects: [
    {
      // 아이패드 Safari (가로 1024x768)
      name: "ipad",
      testIgnore: CLOCK_SPECS,
      use: { ...devices["iPad (gen 7) landscape"], viewport: { width: 1024, height: 768 } },
    },
    {
      // 크롬북 (1366x768)
      name: "chromebook",
      testIgnore: CLOCK_SPECS,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1366, height: 768 } },
    },
    // 시험 시계 프로젝트(ADR 0025 5절): *.clock.spec.ts만 돌고, 프로젝트마다 자기 시계 앱을 본다. 시계 앱을 띄우지 않은 실행(win32·E2E_NO_CLOCK·--project로 기본 프로젝트만 선택)에는 없다.
    ...(process.env.E2E_CLOCK_DIR
      ? [
          {
            name: "ipad-clock",
            testMatch: CLOCK_SPECS,
            use: { ...devices["iPad (gen 7) landscape"], viewport: { width: 1024, height: 768 }, baseURL: `https://localhost:${process.env.E2E_CLOCK_HTTPS_PORT_IPAD}` },
          },
          {
            name: "chromebook-clock",
            testMatch: CLOCK_SPECS,
            use: { ...devices["Desktop Chrome"], viewport: { width: 1366, height: 768 }, baseURL: `https://localhost:${process.env.E2E_CLOCK_HTTPS_PORT_CHROMEBOOK}` },
          },
        ]
      : []),
  ],
});
