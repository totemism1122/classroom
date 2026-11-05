"use client";

// 서버가 렌더하고 정화한 HTML(문항·자료 마크다운)을 보여 주는 유일한 자리(ADR 0018 7절). 이 프로젝트에서 서버 HTML이 DOM에 들어가는 길은 여기 둘뿐이다
// (dangerouslySetInnerHTML과, 문서 밖에서 파싱해 노드를 옮기는 canvas 모드. tests/unit/inner-html-static.test.ts가 이 파일 밖의 주입 자리를 막는다).
// html은 반드시 src/modules/problems/render.ts(renderMarkdown)의 결과여야 한다: 클라이언트에는 마크다운 파서·정화기가 없고, 그 밖의 문자열을 넣으면 정화가 빠진다.
// KaTeX 스타일은 이 컴포넌트가 가져온다(수식을 그리는 모든 화면에 따라온다). 글꼴은 CSS의 파일 주소(url(fonts/KaTeX_….woff2))라 빌드가 .next/static/media로 내보내고,
// CSP font-src 'self'로 충분하다(ADR 0019, E2E가 확인한다). 본문 모양(.rendered-md)은 globals.css의 토큰 기반 규칙이다.
// images="canvas"(학생 문항 화면, ADR 0018 이력 #54): <img>를 DOM에 두지 않고 <canvas>에 그린다. html이 바뀌면 처음부터 다시 만든다.
import "katex/dist/katex.min.css";
import { useLayoutEffect, useRef } from "react";
import { drawIntoCanvas, showImageError, swapImagesForCanvas } from "@/components/protect/canvas-images";

type Props = {
  /** renderMarkdown이 만든 정화된 HTML */
  html: string;
  className?: string;
  "data-testid"?: string;
  /** "canvas"면 그림을 <img> 대신 <canvas>로 그린다(캡처 억제). 기본은 <img>. */
  images?: "img" | "canvas";
};

export function RenderedHtml({ html, className, "data-testid": testId, images = "img" }: Props) {
  const classes = className ? `rendered-md ${className}` : "rendered-md";
  if (images === "canvas") return <CanvasHtml html={html} className={classes} testId={testId} />;
  return <div className={classes} data-testid={testId} dangerouslySetInnerHTML={{ __html: html }} />;
}

function CanvasHtml({ html, className, testId }: { html: string; className: string; testId?: string }) {
  const ref = useRef<HTMLDivElement>(null);

  // 화면에 그려지기 전(커밋 단계)에 DOM을 채운다. 문서 밖에서 파싱한 노드를 그대로 옮기므로 문자열을 다시 직렬화하지 않는다.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const pending = swapImagesForCanvas(parsed);
    root.replaceChildren(...parsed.body.childNodes);
    const controller = new AbortController();
    for (const item of pending) {
      drawIntoCanvas(item, controller.signal).catch(() => {
        if (!controller.signal.aborted) showImageError(item.canvas);
      });
    }
    return () => {
      controller.abort();
      root.replaceChildren();
    };
  }, [html]);

  return <div ref={ref} className={className} data-testid={testId} />;
}
