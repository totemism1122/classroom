"use client";

// AI 답의 수식 표시(이슈 308). 수식 조각만 KaTeX로 그리고 나머지는 React 글자 그대로다.
// 서버가 아니라 브라우저에서 그린다: 답이 SSE로 조각조각 오고 DB에는 글만 있어, 서버 렌더는 응답 모양을 바꿔야 한다.
// HTML 문자열을 넣지 않는다: katex.render가 DOM 노드를 직접 만든다(trust 끔). KaTeX를 불러오기 전과 잘못된 수식은 원문이 보인다.
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { splitMath } from "./math-segments";

type Katex = (typeof import("./katex-runtime"))["default"];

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

function draw(engine: Katex, element: HTMLElement, tex: string, raw: string, display: boolean) {
  try {
    engine.render(tex, element, { ...OPTIONS, displayMode: display });
  } catch {
    element.textContent = raw;
  }
}

/** 조각이 늘어나도(스트리밍) 이미 그린 수식은 다시 그리지 않는다. 안쪽 DOM은 React가 아니라 여기서만 만진다. */
const Formula = memo(function Formula({ tex, raw, display }: { tex: string; raw: string; display: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (katex) {
      draw(katex, element, tex, raw, display);
      return;
    }
    element.textContent = raw;
    let cancelled = false;
    void loadKatex().then(
      (engine) => {
        if (!cancelled) draw(engine, element, tex, raw, display);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [tex, raw, display]);
  // 긴 수식은 말풍선을 넓히지 않고 그 안에서 가로로 민다.
  return <span ref={ref} data-testid="ai-math" className={`max-w-full overflow-x-auto overflow-y-hidden ${display ? "block" : "inline-block align-bottom"}`} />;
});

export function MathText({ text }: { text: string }) {
  const segments = useMemo(() => splitMath(text), [text]);
  return segments.map((segment, index) => (segment.tex === null ? segment.raw : <Formula key={index} tex={segment.tex} raw={segment.raw} display={segment.display} />));
}
