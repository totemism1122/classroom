import { defineConfig, devices } from "@playwright/test";
import { testDbUrl } from "./tests/support/test-db-url";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "./tests/support/test-secrets";

// ADR 0011: Secure 쿠키를 끄지 않기 위해 E2E는 https로 돌린다.
// 시험 전용 TLS 프록시(tests/e2e/support/https-proxy.ts)가 next start(http) 앞에서 TLS를 끝낸다. 운영의 Caddy와 같은 구성이다.
const appPort = 3000;
const httpsPort = 3443;
const dbPort = Number(process.env.E2E_DB_PORT ?? 54329); // tests/e2e/support/global-setup.ts가 같은 값을 쓴다

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/support/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `https://localhost:${httpsPort}`,
    ignoreHTTPSErrors: true, // 프록시 인증서는 실행 때마다 만드는 자체 서명이다
    trace: "on-first-retry",
  },
  projects: [
    {
      // 아이패드 Safari (가로 1024x768)
      name: "ipad",
      use: { ...devices["iPad (gen 7) landscape"], viewport: { width: 1024, height: 768 } },
    },
    {
      // 크롬북 (1366x768)
      name: "chromebook",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1366, height: 768 } },
    },
  ],
  webServer: [
    {
      // package.json의 build·start 스크립트와 같다. pnpm이 PATH에 없는 환경(corepack)에서도 돌도록 실행 파일을 직접 부른다.
      command: "prisma generate && next build && next start",
      url: `http://localhost:${appPort}`,
      reuseExistingServer: !process.env.CI,
      timeout: 300_000,
      env: {
        PORT: String(appPort),
        DATABASE_URL: testDbUrl(dbPort),
        SESSION_SECRET: TEST_SESSION_SECRET,
        CODE_PEPPER: TEST_CODE_PEPPER,
        TOTP_ENC_KEY: TEST_TOTP_ENC_KEY,
      },
    },
    {
      command: "tsx tests/e2e/support/https-proxy.ts",
      port: httpsPort,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: { E2E_HTTPS_PORT: String(httpsPort), E2E_APP_PORT: String(appPort) },
    },
  ],
});
