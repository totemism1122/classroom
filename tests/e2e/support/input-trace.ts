import type { Page } from "@playwright/test";

// 진단(이슈 241): CI의 Linux WebKit에서 fill이 성공했는데 입력란이 비어 있는 실패가 가끔 난다. 다음 실패의 trace(console)에서 원인을 가리려고 남긴다.
// - beforeinput·input이 오지 않았으면 브라우저가 글자를 넣지 않은 것이고, `set`(코드가 value를 씀)이 뒤따르면 화면 코드가 되돌린 것이다.
// - 요소 번호(#n)가 바뀌거나 removed·added가 찍히면 입력란이 새로 만들어졌거나 옮겨진 것이다.
// 기다리거나 가로채지 않아 시험의 순서를 바꾸지 않는다. 값이 로그에 남으므로 `selector`는 시험 자료만 넣는 입력란으로 좁힌다(코드·비밀번호 금지).

/** `page.goto` 전에 부른다. `selector`에 맞는 input·textarea만 기록한다. */
export async function traceInputs(page: Page, selector: string): Promise<void> {
  await page.addInitScript((selector) => {
    const ids = new WeakMap<Node, number>();
    let count = 0;
    const log = (what: string, el: HTMLInputElement | HTMLTextAreaElement, value = el.value) => {
      if (!ids.has(el)) ids.set(el, ++count);
      console.debug(`[input-trace] ${performance.now().toFixed(1)} ${what} #${ids.get(el)} focused=${document.activeElement === el} value=${JSON.stringify(value)}`);
    };
    const matches = (node: unknown): node is HTMLInputElement | HTMLTextAreaElement => node instanceof Element && node.matches(selector);

    for (const type of ["beforeinput", "input", "focus", "blur"]) {
      document.addEventListener(type, (event) => matches(event.target) && log(type, event.target), true);
    }
    for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value")!;
      Object.defineProperty(proto, "value", {
        ...descriptor,
        set(this: HTMLInputElement, next: string) {
          if (matches(this)) log(`set ${JSON.stringify(next)} over`, this);
          descriptor.set!.call(this, next);
        },
      });
    }
    new MutationObserver((records) => {
      for (const record of records) {
        for (const [what, nodes] of [["removed", record.removedNodes], ["added", record.addedNodes]] as const) {
          for (const node of nodes) {
            if (!(node instanceof Element)) continue;
            for (const el of [node, ...node.querySelectorAll(selector)]) if (matches(el)) log(what, el);
          }
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }, selector);
}
