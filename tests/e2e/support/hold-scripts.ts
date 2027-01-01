import type { Page } from "@playwright/test";

/** 앱의 JS 청크를 release() 전까지 붙잡는다(서버 HTML만 보이고 하이드레이션이 시작되지 않은 상태). */
export async function holdScripts(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname.startsWith("/_next/static/chunks/") && url.pathname.endsWith(".js"),
    async (route) => {
      await gate;
      try {
        await route.continue();
      } catch {
        // 붙잡은 사이 문서가 바뀌어 요청이 이미 취소됐다
      }
    },
  );
  return release;
}
