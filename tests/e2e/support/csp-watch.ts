import type { Page } from "@playwright/test";

/**
 * 브라우저의 securitypolicyviolation 이벤트와 CSP 콘솔 오류를 모은다(ADR 0019). goto 전에 불러야 문서의 첫 스크립트보다 먼저 리스너가 붙는다.
 * 돌려주는 함수는 네트워크가 잠잠해지고 페이지와 한 번 왕복한 뒤의 모음을 준다(늦게 도착하는 위반을 읽기 전에 놓치지 않으려는 것).
 * iframe 안 문서의 위반은 그 문서의 일이라 여기서 보이지 않는다(부모의 frame-src 위반은 부모 문서의 이벤트라 보인다).
 */
export async function watchViolations(page: Page): Promise<() => Promise<string[]>> {
  const found: string[] = [];
  await page.exposeFunction("__reportCspViolation", (detail: string) => found.push(`event: ${detail}`));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __reportCspViolation(d: string): void }).__reportCspViolation(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) found.push(`console: ${message.text()}`);
  });
  return async () => {
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => 0);
    return found;
  };
}

/** React가 문서에 hydration을 끝냈다(= 스크립트가 CSP에 막히지 않고 실행됐다). */
export const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));
