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

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/support/global-setup.ts",
  fullyParallel: true,
  // 워커 2개로 고정한다(이슈 #17). Playwright 기본값은 논리 코어의 절반이라 PC마다 다르다(4코어 8스레드 노트북에서 4개).
  // WebKit 워커 4개는 서로와 앱·DB를 CPU·메모리로 다투어, 같은 18건을 돌릴 때 가장 긴 시험이 22.8초(시험당 30초 제한의 3/4)까지 늘었고
  // 제한을 넘겨 간헐 실패했다(요청이 멈춘 것이 아니다. 프록시 로그의 모든 요청은 끝났다). 워커 2개에서는 가장 긴 시험이 8.9초였고 전체도 72초에서 55초로 줄었다.
  // CI 러너(vCPU 4)의 기본값도 2라서 로컬과 CI의 병렬도가 같아진다.
  workers: 2,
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
});
