"use client";

// AI 답의 수식 표시(이슈 308). 수식 조각만 KaTeX로 그리고 나머지는 React 글자 그대로다.
// 서버가 아니라 브라우저에서 그린다: 답이 SSE로 조각조각 오고 DB에는 글만 있어, 서버 렌더는 응답 모양을 바꿔야 한다.
// HTML 문자열을 넣지 않는다: katex.render가 DOM 노드를 직접 만든다(trust 끔). KaTeX를 불러오기 전과 잘못된 수식은 원문이 보인다.
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { splitMath, type MathSegment } from "@/lib/math-segments";

type Katex = (typeof import("./katex-runtime"))["default"];

const WIDE_LABEL = "넓은 수식, 좌우로 밀어 보기";
const BOX = ["inline-block", "max-w-full", "overflow-x-auto", "overflow-y-hidden", "align-bottom"];

const OPTIONS = { throwOnError: true, strict: "ignore", trust: false, maxExpand: 100, maxSize: 20 } as const;

let katex: Katex | null = null;
let loading: Promise<Katex> | null = null;
function loadKatex(): Promise<Katex> {
  loading ??= import("./katex-runtime").then(
    (module) => (katex = module.default),
    (error: unknown) => {
      loading = null; // 연결이 끊겨 못 받았으면 다음 수식에서 다시 받는다
      throw error;
    },
  );
  return loading;
}

/**
 * 넘치는 수식만 가로로 미는 상자로 만들고 키보드 초점과 이름을 준다. 문장 속 수식은 보통 inline이어야 글자 줄에 맞으므로
 * (연산 기호에서는 KaTeX가 줄을 바꾼다) 그래도 말풍선보다 넓은 것만 상자로 바꾼다.
 */
function fit(element: HTMLElement, display: boolean) {
  const width = element.parentElement?.clientWidth ?? 0;
  if (!display) {
    element.classList.remove(...BOX);
    if ([...element.getClientRects()].some((rect) => rect.width > width)) element.classList.add(...BOX);
  }
  if (element.scrollWidth > element.clientWidth && element.clientWidth > 0) {
    element.tabIndex = 0;
    element.setAttribute("role", "group");
    element.setAttribute("aria-label", WIDE_LABEL);
  } else for (const name of ["tabindex", "role", "aria-label"]) element.removeAttribute(name);
}

function draw(engine: Katex, element: HTMLElement, tex: string, raw: string, display: boolean) {
  try {
    engine.render(tex, element, { ...OPTIONS, displayMode: display });
  } catch {
    element.textContent = raw;
  }
}

// 수식은 자리 없이 밖을 덮을 수 있다(\kern·\rule·\smash): 답 말풍선(두 화면)이 overflow-hidden으로 자른다.
/** 조각이 늘어나도(스트리밍) 이미 그린 수식은 다시 그리지 않는다. 안쪽 DOM은 React가 아니라 여기서만 만진다. */
const Formula = memo(function Formula({ tex, raw, display }: { tex: string; raw: string; display: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    const show = (engine: Katex) => {
      if (cancelled) return;
      draw(engine, element, tex, raw, display);
      // 처음 한 번과 말풍선 폭이 바뀔 때, 수식 글꼴이 도착한 뒤에 다시 잰다.
      observer = new ResizeObserver(() => fit(element, display));
      observer.observe(element.parentElement!);
      void document.fonts.ready.then(() => !cancelled && fit(element, display));
    };
    if (katex) show(katex);
    else {
      element.textContent = raw;
      void loadKatex().then(show, () => {});
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [tex, raw, display]);
  // katex.min.css는 layer 밖이라 Tailwind 유틸리티보다 앞선다: 여백을 없애려면 !가 필요하다.
  return <span ref={ref} data-testid="ai-math" className={display ? "block max-w-full overflow-x-auto overflow-y-hidden [&_.katex-display]:my-0!" : undefined} />;
});

export function MathText({ text }: { text: string }) {
  const segments = useMemo(() => splitMath(text), [text]);
  const isDisplay = (segment: MathSegment | undefined) => segment !== undefined && segment.tex !== null && segment.display;
  return segments.map((segment, index) => {
    if (segment.tex !== null) return <Formula key={index} tex={segment.tex} raw={segment.raw} display={segment.display} />;
    // 따로 한 줄 수식은 그 자체로 줄이 바뀐다: 붙은 줄바꿈을 그대로 두면 pre-wrap에서 빈 줄이 더 생긴다.
    let plain = segment.raw;
    if (isDisplay(segments[index - 1])) plain = plain.replace(/^\n/, "");
    if (isDisplay(segments[index + 1])) plain = plain.replace(/\n$/, "");
    return plain;
  });
}

// 한 줄 문항 요약의 수식(이슈 326). 표의 칸과 긴 목록에 쓰므로 화면에 들어온 것부터 그리고, 같은 수식은 그린 결과를 복사한다.
/** 수식 높이의 상한(둘레 글자의 em). 표 한 행(44px)에 들어가는 높이다. */
const LINE_MAX_EM = 2.6;
/** 이보다 더 줄여야 하는 수식은 읽을 수 없으므로 원문을 보인다. */
const LINE_MIN_SCALE = 0.7;
/** katex.min.css의 `.katex { font-size: 1.21em }` */
const KATEX_EM = 1.21;
const LINE_CACHE_MAX = 500;
const lineCache = new Map<string, HTMLSpanElement>();

/**
 * 한 줄에 들어갈 모양으로 그린 span. 높이는 화면을 재지 않고 KaTeX가 적어 둔 strut(em)으로 정한다(배치 계산이 들지 않는다).
 * strut 밖으로 뻗는 수식(\smash 등)은 부르는 쪽의 overflow-hidden이 자른다.
 */
function lineFormula(engine: Katex, tex: string, raw: string): HTMLSpanElement {
  let span = lineCache.get(tex);
  if (span) return span;
  span = document.createElement("span");
  draw(engine, span, tex, raw, false);
  const struts = [...span.querySelectorAll<HTMLElement>(".katex-html > .base > .strut")].map((strut) => {
    const depth = -(parseFloat(strut.style.verticalAlign) || 0);
    return { ascent: (parseFloat(strut.style.height) || 0) - depth, depth };
  });
  const height = (Math.max(0, ...struts.map((s) => s.ascent)) + Math.max(0, ...struts.map((s) => s.depth))) * KATEX_EM;
  if (height > LINE_MAX_EM) {
    const scale = LINE_MAX_EM / height;
    if (scale < LINE_MIN_SCALE) span.textContent = raw;
    else span.style.fontSize = `${scale.toFixed(3)}em`;
  }
  if (lineCache.size >= LINE_CACHE_MAX) lineCache.clear();
  lineCache.set(tex, span);
  return span;
}

const LineFormula = memo(function LineFormula({ tex, raw }: { tex: string; raw: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let cancelled = false;
    const paint = (engine: Katex) => {
      if (cancelled) return;
      const done = lineFormula(engine, tex, raw).cloneNode(true) as HTMLSpanElement;
      element.style.fontSize = done.style.fontSize;
      element.replaceChildren(...done.childNodes);
    };
    element.style.fontSize = "";
    element.textContent = raw;
    // 수식이 아니라 둘러싼 상자를 본다: 말줄임 뒤로 밀린 수식도 그 칸이 보이면 함께 그린다.
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      if (katex) paint(katex);
      else void loadKatex().then(paint, () => {});
    });
    observer.observe(element.parentElement!);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [tex, raw]);
  return <span ref={ref} data-testid="ai-math" />;
});

/** 한 줄 요약(이슈 326): 모두 문장 속 수식으로 그리고 넓혀 보는 상자를 만들지 않는다. 넘치는 것은 부르는 쪽의 overflow-hidden이 자른다. */
export const MathLine = memo(function MathLine({ text }: { text: string }) {
  const segments = useMemo(() => splitMath(text), [text]);
  return segments.map((segment, index) => (segment.tex === null ? segment.raw : <LineFormula key={index} tex={segment.tex} raw={segment.raw} />));
});
