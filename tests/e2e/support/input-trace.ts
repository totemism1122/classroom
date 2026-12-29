import type { Page } from "@playwright/test";

// 진단(이슈 241): CI의 Linux WebKit에서 fill이 성공했는데 입력란이 비어 있는 실패가 가끔 난다. 다음 실패의 trace(console)에서 원인을 가리려고 남긴다.
// - beforeinput·input이 오지 않았고 `blur`도 없을 때만 브라우저가 글자를 넣지 않은 것이다. `blur`가 있으면 초점이 `to=`의 칸으로 옮겨 가 글자가 그리로 갔을 수 있다.
// - 더 정확히는 `focus`가 있고 `blur`와 `removed`가 모두 없을 때다. WebKit의 `focus` 줄 `sel=`은 0,0일 수 있어 `beforeinput` 뒤의 줄로 읽는다.
// - `set`(코드가 value를 씀)이 뒤따르면 화면 코드가 되돌린 것이다. `sel=`(커서 자리)은 값이 들어갔다 되돌려졌는지 가르는 단서다.
// - 요소 번호(#n)가 바뀌거나 removed·added가 찍히면 입력란이 새로 만들어졌거나 옮겨진 것이다.
// 기다리거나 가로채지 않아 시험의 순서를 바꾸지 않는다. 값이 로그에 남으므로 `selector`는 시험 자료만 넣는 입력란으로 좁힌다(코드·비밀번호 금지).

/** `page.goto` 전에 부른다. `selector`에 맞는 input·textarea만 기록한다. */
export async function traceInputs(page: Page, selector: string): Promise<void> {
  await page.addInitScript((selector) => {
    const ids = new WeakMap<Node, number>();
    let count = 0;
    const log = (what: string, el: HTMLInputElement | HTMLTextAreaElement) => {
      if (!ids.has(el)) ids.set(el, ++count);
      console.debug(`[input-trace] ${performance.now().toFixed(1)} ${what} #${ids.get(el)} focused=${document.activeElement === el} sel=${el.selectionStart},${el.selectionEnd} value=${JSON.stringify(el.value)}`);
    };
    const matches = (node: unknown): node is HTMLInputElement | HTMLTextAreaElement => node instanceof Element && node.matches(selector);

    for (const type of ["beforeinput", "input", "focus"]) {
      document.addEventListener(type, (event) => matches(event.target) && log(type, event.target), true);
    }
    // 옮겨 간 칸은 이름만 남긴다(값은 남기지 않는다: selector 밖의 칸일 수 있다).
    const nameOf = (el: EventTarget | null) => (el instanceof Element ? `${el.tagName.toLowerCase()} ${JSON.stringify(el.getAttribute("aria-label") ?? el.id)}` : "none");
    document.addEventListener("blur", (event) => matches(event.target) && log(`blur to=${nameOf(event.relatedTarget)}`, event.target), true);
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
