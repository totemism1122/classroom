import type { Page } from "@playwright/test";

// 이슈 241: 서버 답이 「글자는 글 상자에 들어갔고 React는 아직 모르는」 틈에 처리되게 만든다.
// WebKit은 응답을 풀어 놓고도 그 뒤처리(microtask)를 돌리기 전에 글자를 넣을 수 있고, 그러면 뒤처리는 input 사건의 첫 처리기가 끝난 자리에서 돈다.
// 타이밍 운에 맡기지 않고 같은 순서를 만든다: 답을 쥐고 있다가 window의 capture 단계(React보다 먼저)에서 푼다.
// 답은 본문까지 미리 읽어 두어, 푼 뒤의 처리가 microtask만으로 끝난다.

/** `path`로 끝나는 다음 요청(`method`)의 답을 쥐고 돌아온다. 그 답은 다음 input 사건 도중에 화면에 전해진다. `act`는 그 요청을 일으킨다(기본: online 사건). */
export async function answerDuringNextInput(page: Page, path: string, act: () => Promise<unknown> = () => page.evaluate(() => void window.dispatchEvent(new Event("online"))), method = "GET"): Promise<void> {
  await page.evaluate(({ path, method }) => {
    const w = window as unknown as { __held?: boolean; __release?: () => void };
    const real = window.fetch;
    w.__held = false;
    window.fetch = async (input, init) => {
      const response = await real.call(window, input, init);
      if ((init?.method ?? "GET") !== method || !String(input).endsWith(path) || w.__held) return response;
      w.__held = true;
      window.fetch = real;
      const text = await response.text();
      return new Promise<Response>((resolve) => {
        window.addEventListener("input", () => resolve({ ok: response.ok, status: response.status, headers: response.headers, text: () => Promise.resolve(text) } as Response), { capture: true, once: true });
      });
    };
  }, { path, method });
  await act();
  await page.waitForFunction(() => (window as unknown as { __held?: boolean }).__held);
}
