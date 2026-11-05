"use client";

import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";

// PDF.js 뷰어(이슈 #50, ADR 0018 5절·0019). 쪽마다 <canvas> 하나를 그리고, 화면 근처에 온 쪽만 그린다(긴 pdf도 메모리를 덜 쓴다).
//  - 빌드: pdfjs-dist의 legacy 빌드(오래된 아이패드 Safari 호환). 버전은 package.json에 고정(ADR 0018 이력 #50).
//  - 워커: 같은 출처 파일(`new URL(…, import.meta.url)`이 빌드 때 /_next/static 아래로 나간다). CSP `worker-src 'self' blob:`과 맞는다.
//  - 파일은 같은 출처 fetch로 받는다(sandbox CSP가 붙은 파일 응답도 fetch에는 영향이 없다). Range를 쓰므로 큰 파일도 앞쪽부터 열린다.
//  - useWasm: false — WebAssembly는 CSP script-src에 'wasm-unsafe-eval'이 있어야 하므로 쓰지 않고 JS 디코더로 돌린다(위반 0 유지).
//  - 글꼴·CMap 데이터 파일은 따로 서빙하지 않는다(내장 글꼴만 그린다).

type Props = {
  /** pdf 바이트를 주는 같은 출처 주소 */
  src: string;
  /** 접근성 이름(쪽 canvas의 설명에 쓴다) */
  title: string;
};

type LoadState = { kind: "loading" } | { kind: "ready"; pdf: PDFDocumentProxy; aspect: number } | { kind: "error"; message: string };

const MAX_CANVAS_PIXELS = 8_000_000; // iOS Safari는 canvas 하나가 1,600만 픽셀을 넘으면 그리지 못한다. 절반 아래로 둔다.
const NEAR_VIEWPORT = "800px 0px";
const RESIZE_DEBOUNCE_MS = 150;

function failureMessage(error: unknown): string {
  const named = error as { name?: string; status?: number } | null;
  if (named?.status === 401 || named?.status === 403) return "이 파일을 볼 권한이 없습니다. 다시 로그인해 주세요.";
  if (named?.status === 404) return "파일을 찾을 수 없습니다.";
  if (named?.name === "InvalidPDFException" || named?.name === "FormatError") return "pdf 파일을 열 수 없습니다. 내려받아 확인해 주세요.";
  return "pdf를 표시하지 못했습니다. 새 창에서 열거나 내려받아 주세요.";
}

let workerReady = false;
async function loadPdfjs() {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if (!workerReady) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();
    workerReady = true;
  }
  return pdfjs;
}

export function PdfViewer({ src, title }: Props) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const holder = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => Promise<void>) | null = null;
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const task = pdfjs.getDocument({ url: src, useWasm: false });
        destroy = () => task.destroy();
        const pdf = await task.promise;
        const first = await pdf.getPage(1);
        const { width: w, height: h } = first.getViewport({ scale: 1 });
        if (!cancelled) setState({ kind: "ready", pdf, aspect: h / w });
      } catch (error) {
        if (!cancelled) setState({ kind: "error", message: failureMessage(error) });
      }
    })();
    return () => {
      cancelled = true;
      void destroy?.();
    };
  }, [src]);

  // 컨테이너 폭에 맞춰 그린다(회전·사이드바 접기로 폭이 바뀌면 다시 그린다).
  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    const update = () => setWidth(Math.floor(element.clientWidth));
    // 사이드바를 접고 펼치는 동안 폭이 연달아 바뀌므로 멈춘 뒤에 한 번만 다시 그린다.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(update, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(element);
    update();
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={holder} data-testid="pdf-viewer" data-state={state.kind} className="rounded border border-line bg-bg-subtle p-2">
      {state.kind === "loading" && (
        <p role="status" className="p-4 text-fg-muted">
          pdf를 불러오는 중…
        </p>
      )}
      {state.kind === "error" && (
        <p role="alert" className="p-4 text-danger">
          {state.message}
        </p>
      )}
      {state.kind === "ready" && width > 0 && (
        <div className="flex flex-col gap-2">
          {Array.from({ length: state.pdf.numPages }, (_, index) => (
            <PdfPage key={index + 1} pdf={state.pdf} pageNumber={index + 1} width={Math.max(width - 16, 120)} aspect={state.aspect} label={`${title} ${index + 1}쪽`} />
          ))}
        </div>
      )}
    </div>
  );
}

type PageProps = { pdf: PDFDocumentProxy; pageNumber: number; width: number; aspect: number; label: string };

function PdfPage({ pdf, pageNumber, width, aspect, label }: PageProps) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(pageNumber === 1);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => setNear(entries.some((entry) => entry.isIntersecting)), { rootMargin: NEAR_VIEWPORT });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const target = canvas.current;
    const element = box.current;
    if (!target || !element) return;
    // 그려졌는지는 DOM 표식으로만 남긴다(시험이 읽는다). React 상태로 두면 효과 안에서 상태를 바꾸게 된다.
    element.dataset.rendered = "false";
    if (!near) {
      // 멀어진 쪽은 canvas 비트맵을 비워 메모리를 돌려준다(CSS 크기는 그대로라 스크롤 위치가 흔들리지 않는다).
      target.width = 0;
      target.height = 0;
      return;
    }
    let cancelled = false;
    let task: RenderTask | null = null;
    let page: PDFPageProxy | null = null;
    (async () => {
      try {
        page = await pdf.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        const cssScale = width / base.width;
        let outputScale = Math.min(window.devicePixelRatio || 1, 2);
        while (outputScale > 1 && base.width * cssScale * outputScale * base.height * cssScale * outputScale > MAX_CANVAS_PIXELS) outputScale -= 0.25;
        const viewport = page.getViewport({ scale: cssScale * outputScale });
        if (cancelled) return;
        target.width = Math.floor(viewport.width);
        target.height = Math.floor(viewport.height);
        target.style.width = `${Math.floor(viewport.width / outputScale)}px`;
        target.style.height = `${Math.floor(viewport.height / outputScale)}px`;
        task = page.render({ canvas: target, viewport });
        await task.promise;
        if (!cancelled) element.dataset.rendered = "true";
      } catch (error) {
        // 다시 그리려고 취소한 것은 오류가 아니다. 그 밖의 실패는 그 쪽이 빈 채로 남는다.
        if (!cancelled && (error as { name?: string })?.name !== "RenderingCancelledException") console.error("pdf 쪽을 그리지 못했습니다", pageNumber, error);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      page?.cleanup();
    };
  }, [pdf, pageNumber, width, near]);

  return (
    <div ref={box} data-testid="pdf-page" data-page={pageNumber} data-rendered="false" style={{ minHeight: Math.round(width * aspect), maxWidth: width }} className="mx-auto w-full bg-bg">
      <canvas ref={canvas} role="img" aria-label={label} className="mx-auto block" />
    </div>
  );
}
