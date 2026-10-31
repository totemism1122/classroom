import { test as base, expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

// diag(#24): iPad E2E 간헐 실패의 원인 규명용 진단 계측. 병합 전에 이 파일과 세 spec의 import를 되돌린다.
// 시험은 평소와 똑같이 돌고, 실패한 시도(와 재시도 시도: 대조군)에서만 시각순 기록을 stdout과 첨부(diag.json·diag.txt)로 남긴다.
//
// 기록 = { t(ms, epoch), src, type, ... }
//   src=page : 페이지 안 init script. t = performance.timeOrigin + performance.now(). console.log("[diag]"+JSON)로도 찍혀 문서 내비게이션을 넘어 모인다.
//   src=pw   : Playwright 쪽(Locator.fill/click/press 등의 시작·끝, 네트워크, 로드 이벤트). t = Date.now().

type Rec = Record<string, unknown> & { t: number; src: "page" | "pw"; type: string };

/** 페이지 안에서 도는 계측. 직렬화되어 init script가 되므로 바깥 식별자를 쓰지 않는다. */
function installDiag(): void {
  if (window !== window.top) return;
  const doc = Math.random().toString(36).slice(2, 6);
  const now = () => performance.timeOrigin + performance.now();
  const rec = (type: string, extra: Record<string, unknown> = {}) => {
    try {
      console.log("[diag]" + JSON.stringify({ t: now(), src: "page", type, doc, url: location.pathname + location.search, ...extra }));
    } catch {
      // 계측 실패는 시험에 영향을 주지 않는다
    }
  };
  const describe = (el: unknown): string => {
    if (!(el instanceof Element)) return el === document ? "document" : el === window ? "window" : String(el);
    const attr = (n: string) => el.getAttribute(n);
    return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${attr("name") ? `[name=${attr("name")}]` : ""}${attr("data-testid") ? `[data-testid=${attr("data-testid")}]` : ""}`;
  };
  const hasReact = (el: Element) => Object.keys(el).some((k) => k.startsWith("__reactProps$"));
  /** 대상 자신의 hydrated 여부와, 가장 가까운 hydrated 조상까지의 거리(-1 = 없음) */
  const hydration = (el: unknown) => {
    if (!(el instanceof Element)) return { self: null, up: null };
    let depth = 0;
    for (let cur: Element | null = el; cur; cur = cur.parentElement, depth++) if (hasReact(cur)) return { self: depth === 0, up: depth };
    return { self: false, up: -1 };
  };
  const typing = (el: unknown) => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

  rec("init", { readyState: document.readyState });
  document.addEventListener("readystatechange", () => rec("readystatechange", { readyState: document.readyState }));
  document.addEventListener("DOMContentLoaded", () => rec("DOMContentLoaded"));
  window.addEventListener("load", () => rec("load"));
  window.addEventListener("pagehide", () => rec("pagehide", { note: "문서 내비게이션/언로드" }));
  window.addEventListener("beforeunload", () => rec("beforeunload", { note: "문서 내비게이션/언로드" }));

  // window의 keydown 리스너 등록·해제 시각 (H2)
  const nativeAdd = EventTarget.prototype.addEventListener;
  const nativeRemove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (this === window && type === "keydown") {
      const src = typeof listener === "function" ? listener.toString().slice(0, 90) : "(object)";
      rec("window-keydown-add", { listener: src });
    }
    return nativeAdd.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
    if (this === window && type === "keydown") rec("window-keydown-remove");
    return nativeRemove.call(this, type, listener, options);
  };

  // 캡처 단계에서 본 사용자 상호작용 (H1·H3·H5)
  for (const type of ["click", "keydown", "input", "submit"] as const) {
    nativeAdd.call(
      document,
      type,
      (event: Event) => {
        const target = event.target;
        const h = hydration(target);
        const extra: Record<string, unknown> = {
          evt: type,
          target: describe(target),
          hydratedSelf: h.self,
          hydratedUpDepth: h.up,
          active: describe(document.activeElement),
          activeTyping: typing(document.activeElement),
          targetTyping: typing(target),
        };
        if (event instanceof KeyboardEvent) extra.key = event.key;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) extra.value = target.type === "password" ? `(len ${target.value.length})` : target.value.slice(0, 40);
        if (type === "submit" && target instanceof HTMLFormElement) {
          extra.form = { action: target.getAttribute("action"), method: target.method };
          setTimeout(() => rec("submit-after", { evt: "submit", target: describe(target), defaultPrevented: event.defaultPrevented }), 0);
        }
        if (type === "click" && target instanceof Element) {
          const submit = target.closest("button, input[type=submit]");
          extra.clickSubmitsForm = submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement ? submit.type === "submit" && !!submit.form : false;
        }
        rec("event", extra);
      },
      true,
    );
  }

  // fetch 요청·응답 (H4). 네이티브 폼 제출은 fetch가 아니므로 여기 나타나지 않는다.
  const nativeFetch = window.fetch;
  let seq = 0;
  window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    const id = ++seq;
    const input = args[0];
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (args[1]?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = (() => {
      try {
        const u = new URL(url, location.href);
        return u.pathname + u.search;
      } catch {
        return url;
      }
    })();
    const started = now();
    rec("fetch-start", { id, method, fetchUrl: path });
    return nativeFetch.apply(this, args).then(
      (res) => {
        rec("fetch-response", { id, method, fetchUrl: path, status: res.status, ms: Math.round(now() - started) });
        return res;
      },
      (error: unknown) => {
        rec("fetch-error", { id, method, fetchUrl: path, ms: Math.round(now() - started), error: String(error) });
        throw error;
      },
    );
  };

  // React가 처음 요소에 props를 붙인 시각(= 해당 부분 hydration 진행)을 근사한다. 25ms 간격 폴링, 최대 60초.
  const found = { container: false, props: false };
  let ticks = 0;
  const poll = setInterval(() => {
    ticks++;
    if (!found.container && Object.keys(document).some((k) => k.startsWith("__reactContainer$"))) {
      found.container = true;
      rec("react-container-seen");
    }
    if (!found.props && document.body && [...document.body.querySelectorAll("button, input, a, form")].some(hasReact)) {
      found.props = true;
      rec("react-props-seen");
    }
    if ((found.container && found.props) || ticks > 2400) clearInterval(poll);
  }, 25);
}

// ---- Playwright 쪽 ----

let current: { records: Rec[] } | null = null;
let testsInWorker = 0;
const workerLoadedAt = Date.now();
const push = (record: Omit<Rec, "src" | "t"> & { t?: number }) => current?.records.push({ src: "pw", t: Date.now(), ...record } as Rec);

const PATCHED = Symbol.for("diag.patched");
type Patchable = Record<string | symbol, unknown>;

/** Locator/Page의 상호작용 메서드를 감싸 시작·끝 시각을 남긴다. 워커당 한 번만 한다. */
function patchPlaywright(page: Page): void {
  const wrap = (proto: Patchable, names: string[], label: (self: unknown, args: unknown[]) => string) => {
    for (const name of names) {
      const original = proto[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
      if (typeof original !== "function") continue;
      proto[name] = async function (this: unknown, ...args: unknown[]) {
        const what = label(this, args);
        const started = Date.now();
        push({ type: "pw-action-start", action: name, what });
        try {
          return await original.apply(this, args);
        } finally {
          push({ type: "pw-action-end", action: name, what, ms: Date.now() - started });
        }
      };
    }
  };
  const locatorProto = Object.getPrototypeOf(page.locator("body")) as Patchable;
  if (!locatorProto[PATCHED]) {
    locatorProto[PATCHED] = true;
    // fill 값은 짧을 때만 남긴다(긴 값은 비밀번호일 수 있다)
    wrap(locatorProto, ["fill", "click", "press", "check", "uncheck", "pressSequentially"], (self, args) => {
      const arg = typeof args[0] === "string" && args[0].length <= 10 ? ` ${JSON.stringify(args[0])}` : typeof args[0] === "string" ? ` (len ${args[0].length})` : "";
      return `${String(self)}${arg}`;
    });
  }
  const pageProto = Object.getPrototypeOf(page) as Patchable;
  if (!pageProto[PATCHED]) {
    pageProto[PATCHED] = true;
    wrap(pageProto, ["goto", "reload", "waitForURL"], (_self, args) => (typeof args[0] === "string" ? args[0] : String(args[0])));
  }
}

function watchContext(context: BrowserContext): void {
  context.on("console", (message) => {
    const text = message.text();
    if (text.startsWith("[diag]")) {
      try {
        const parsed = JSON.parse(text.slice(6)) as Rec;
        current?.records.push({ ...parsed, rt: Date.now() });
      } catch {
        // 형식이 어긋난 줄은 버린다
      }
    } else if (message.type() === "error" || message.type() === "warning") {
      push({ type: "console", level: message.type(), text: text.slice(0, 200) });
    }
  });
  const interesting = (type: string) => ["document", "fetch", "xhr", "script"].includes(type);
  const short = (url: string) => {
    try {
      const u = new URL(url);
      return u.pathname.length > 70 ? `${u.pathname.slice(0, 35)}...${u.pathname.slice(-30)}` : u.pathname + u.search;
    } catch {
      return url;
    }
  };
  context.on("request", (request) => {
    if (interesting(request.resourceType())) push({ type: "net-req", kind: request.resourceType(), method: request.method(), path: short(request.url()) });
  });
  context.on("requestfinished", (request) => {
    if (!interesting(request.resourceType())) return;
    void request.response().then((response) => push({ type: "net-done", kind: request.resourceType(), method: request.method(), path: short(request.url()), status: response?.status() }));
  });
  context.on("requestfailed", (request) => {
    if (interesting(request.resourceType())) push({ type: "net-fail", kind: request.resourceType(), method: request.method(), path: short(request.url()), error: request.failure()?.errorText });
  });
  context.on("page", (page) => {
    page.on("domcontentloaded", () => push({ type: "pw-domcontentloaded", pageUrl: new URL(page.url()).pathname }));
    page.on("load", () => push({ type: "pw-load", pageUrl: new URL(page.url()).pathname }));
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) push({ type: "pw-framenavigated", pageUrl: new URL(frame.url()).pathname });
    });
    page.on("pageerror", (error) => push({ type: "pageerror", text: error.message.slice(0, 200) }));
  });
}

const KEYS = new Set(["src", "t", "rt", "type", "doc"]);
function formatLine(r: Rec, origin: number): string {
  const rest = Object.entries(r)
    .filter(([k]) => !KEYS.has(k))
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  return `${String(Math.round(r.t - origin)).padStart(7)}ms ${r.src === "page" ? `page:${String(r.doc)}` : "pw"} ${r.type} ${rest}`;
}

async function report(testInfo: TestInfo, records: Rec[], startedAt: number): Promise<void> {
  const sorted = [...records].sort((a, b) => a.t - b.t);
  const header = [
    `[diag] ${testInfo.project.name} ${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} "${testInfo.title}"`,
    `[diag] status=${testInfo.status} expected=${testInfo.expectedStatus} retry=${testInfo.retry} worker=${testInfo.workerIndex} parallelIndex=${testInfo.parallelIndex} testIndexInWorker=${testsInWorker} workerAgeMs=${startedAt - workerLoadedAt} startedAt=${new Date(startedAt).toISOString()}`,
    `[diag] 기준 시각 0ms = 시험 시작. 타임라인(${sorted.length}줄):`,
  ];
  const lines = sorted.map((r) => formatLine(r, startedAt));
  const text = [...header, ...lines].join("\n");
  console.log(text.split("\n").map((l) => (l.startsWith("[diag]") ? l : `[diag]   ${l}`)).join("\n"));
  await testInfo.attach("diag.txt", { body: text, contentType: "text/plain" });
  await testInfo.attach("diag.json", { body: JSON.stringify({ meta: { project: testInfo.project.name, title: testInfo.title, status: testInfo.status, retry: testInfo.retry, startedAt, testsInWorker }, records: sorted }, null, 1), contentType: "application/json" });
}

export const test = base.extend<{ diag: void }>({
  diag: [
    async ({ context, page }, use, testInfo) => {
      testsInWorker++;
      const startedAt = Date.now();
      const state = { records: [] as Rec[] };
      current = state;
      watchContext(context);
      patchPlaywright(page);
      await context.addInitScript(installDiag);
      push({ type: "test-start", project: testInfo.project.name });
      await use();
      push({ type: "test-end", status: testInfo.status });
      current = null;
      // 실패한 시도와 재시도(대조군)에서만 출력한다(DIAG_ALWAYS=1이면 항상. 로컬 확인용)
      if (testInfo.status !== testInfo.expectedStatus || testInfo.retry > 0 || process.env.DIAG_ALWAYS) await report(testInfo, state.records, startedAt);
    },
    { auto: true },
  ],
});

export { expect, type Page };
