"use client";

import { ChevronLeft, ChevronRight, Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { useCallback, useEffect, useRef, useState } from "react";

// PDF.js 뷰어(이슈 #50, ADR 0018 이력 #50·ADR 0019). 쪽마다 <canvas> 하나를 그리고, 화면 근처에 온 쪽만 그린다(긴 pdf도 메모리를 덜 쓴다).
//  - 빌드: pdfjs-dist의 legacy 빌드(오래된 아이패드 Safari 호환). 버전은 package.json에 고정.
//  - 워커: 번들러가 같은 출처 파일(/_next/static/media)로 내보낸다. CSP `worker-src 'self'`로 충분하다(blob: 워커는 쓰지 않는다).
//  - 데이터 파일: cMap·표준 글꼴은 같은 출처 `/pdfjs/<버전>/…`(scripts/copy-pdfjs-data.ts가 빌드 때 public에 복사). 한글 pdf의 predefined CMap
//    (UniKS-UCS2-H 등)이 없으면 그 글꼴이 오류 글꼴이 되어 글자가 비므로 글꼴 내장 여부와 상관없이 필요하다.
//  - 파일은 같은 출처 fetch로 받는다(sandbox CSP가 붙은 파일 응답도 fetch에는 영향이 없다). Range를 쓰므로 큰 파일도 앞쪽부터 열린다.
//  - useWasm: false — WebAssembly는 CSP script-src에 'wasm-unsafe-eval'이 있어야 하므로 쓰지 않고 JS 디코더로 돌린다(위반 0 유지).
//  - 쪽 이동(이전·다음·번호)과 확대·축소·폭 맞춤. 배율을 바꾸면 그 배율로 다시 그려 흐려지지 않는다(canvas가 8백만 화소를 넘으면 해상도만 낮춘다).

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
/** 폭 맞춤(1)을 기준으로 한 확대 단계 */
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;
const FIT = ZOOM_STEPS.indexOf(1);
const PAGE_GAP_PX = 8;
const HOLDER_PADDING_PX = 16;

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

const TOOL = "inline-flex min-h-touch min-w-touch items-center justify-center rounded border border-line-strong bg-bg px-3 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";

export function PdfViewer({ src, title }: Props) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const holder = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [zoomIndex, setZoomIndex] = useState(FIT);
  const [current, setCurrent] = useState(1);
  const [typed, setTyped] = useState<string | null>(null); // 번호 입력칸에 치는 중인 값(null이면 현재 쪽을 보여 준다)
  const numPages = state.kind === "ready" ? state.pdf.numPages : 0;

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => Promise<void>) | null = null;
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const data = `/pdfjs/${pdfjs.version}/`;
        const task = pdfjs.getDocument({ url: src, useWasm: false, cMapUrl: `${data}cmaps/`, cMapPacked: true, standardFontDataUrl: `${data}standard_fonts/` });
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

  const pageElements = useCallback(() => [...(holder.current?.querySelectorAll<HTMLElement>('[data-testid="pdf-page"]') ?? [])], []);

  const goTo = useCallback(
    (page: number) => {
      const target = Math.min(Math.max(Math.round(page), 1), Math.max(numPages, 1));
      setCurrent(target);
      setTyped(null);
      pageElements()[target - 1]?.scrollIntoView({ block: "start" });
    },
    [numPages, pageElements],
  );

  // 스크롤하면 화면 위쪽 1/3 선에 걸린 쪽이 현재 쪽이다.
  useEffect(() => {
    if (numPages === 0) return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const line = window.innerHeight / 3;
        const pages = pageElements();
        let found = 1;
        for (let i = 0; i < pages.length; i++) {
          if (pages[i].getBoundingClientRect().top <= line) found = i + 1;
          else break;
        }
        setCurrent(found);
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
    };
  }, [numPages, pageElements]);

  // 배율을 바꾸면 쪽 높이가 달라지므로 보던 쪽이 화면에서 벗어나지 않게 그 쪽으로 다시 맞춘다.
  const zoomed = useRef(false);
  useEffect(() => {
    if (!zoomed.current) return void (zoomed.current = true);
    pageElements()[current - 1]?.scrollIntoView({ block: "start" });
    // current는 일부러 건다: 배율이 바뀐 순간의 쪽만 필요하다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomIndex]);

  const zoom = ZOOM_STEPS[zoomIndex];
  const fitWidth = Math.max(width - HOLDER_PADDING_PX, 120);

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
        <>
          <div role="toolbar" aria-label={`${title} 쪽 이동과 확대`} className="sticky top-12 z-10 mb-2 flex flex-wrap items-center gap-2 rounded border border-line bg-bg p-2">
            <button type="button" className={TOOL} aria-label="이전 쪽" disabled={current <= 1} onClick={() => goTo(current - 1)}>
              <ChevronLeft aria-hidden className="size-5" />
            </button>
            <form
              noValidate // 범위 밖 번호는 브라우저 검증 말풍선이 막지 않고 goTo가 처음·끝 쪽으로 맞춘다
              className="flex items-center gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                const page = Number(typed);
                if (typed !== null && Number.isFinite(page)) goTo(page);
                else setTyped(null);
              }}
            >
              <label className="flex items-center gap-1">
                <span className="sr-only">쪽 번호</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={numPages}
                  value={typed ?? current}
                  onChange={(event) => setTyped(event.target.value)}
                  onBlur={() => setTyped(null)}
                  className="min-h-touch w-16 rounded border border-line-strong bg-bg px-2 text-center"
                />
              </label>
              <span aria-label={`전체 ${numPages}쪽`}>/ {numPages}</span>
            </form>
            <button type="button" className={TOOL} aria-label="다음 쪽" disabled={current >= numPages} onClick={() => goTo(current + 1)}>
              <ChevronRight aria-hidden className="size-5" />
            </button>
            <span className="mx-1 hidden h-6 w-px bg-line-strong md:block" aria-hidden />
            <button type="button" className={TOOL} aria-label="축소" disabled={zoomIndex <= 0} onClick={() => setZoomIndex((i) => Math.max(i - 1, 0))}>
              <ZoomOut aria-hidden className="size-5" />
            </button>
            <output data-testid="pdf-zoom" aria-label="배율" className="min-w-12 text-center">
              {Math.round(zoom * 100)}%
            </output>
            <button type="button" className={TOOL} aria-label="확대" disabled={zoomIndex >= ZOOM_STEPS.length - 1} onClick={() => setZoomIndex((i) => Math.min(i + 1, ZOOM_STEPS.length - 1))}>
              <ZoomIn aria-hidden className="size-5" />
            </button>
            <button type="button" className={TOOL} aria-label="폭 맞춤" disabled={zoomIndex === FIT} onClick={() => setZoomIndex(FIT)}>
              <Maximize2 aria-hidden className="size-5" />
              <span className="ml-2 hidden md:inline">폭 맞춤</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <div className="flex flex-col" style={{ gap: PAGE_GAP_PX }}>
              {Array.from({ length: state.pdf.numPages }, (_, index) => (
                <PdfPage key={index + 1} pdf={state.pdf} pageNumber={index + 1} width={Math.round(fitWidth * zoom)} aspect={state.aspect} label={`${title} ${index + 1}쪽`} />
              ))}
            </div>
          </div>
        </>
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
    if (!near) return; // 멀리 있는 쪽은 그리지 않는다(아래 정리가 이미 비트맵을 비웠다)
    let cancelled = false;
    let task: RenderTask | null = null;
    let page: PDFPageProxy | null = null;
    (async () => {
      try {
        page = await pdf.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        const cssScale = width / base.width; // 화면에서 차지하는 크기
        // 그리는 해상도: 화면 배율(최대 2)을 곱하되 canvas가 8백만 화소를 넘지 않게 줄인다. 아주 큰 쪽·큰 배율은 해상도만 낮아지고 화면 크기는 그대로다.
        let renderScale = cssScale * Math.min(window.devicePixelRatio || 1, 2);
        const pixels = base.width * base.height * renderScale * renderScale;
        if (pixels > MAX_CANVAS_PIXELS) renderScale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
        const viewport = page.getViewport({ scale: renderScale });
        if (cancelled) return;
        target.width = Math.floor(viewport.width);
        target.height = Math.floor(viewport.height);
        target.style.width = `${Math.floor(base.width * cssScale)}px`;
        target.style.height = `${Math.floor(base.height * cssScale)}px`;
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
      // 비트맵을 비워 메모리를 돌려준다(멀어졌거나 다시 그리기 전. CSS 크기는 그대로라 스크롤 위치가 흔들리지 않는다).
      target.width = 0;
      target.height = 0;
    };
  }, [pdf, pageNumber, width, near]);

  return (
    <div ref={box} data-testid="pdf-page" data-page={pageNumber} data-rendered="false" style={{ width, minHeight: Math.round(width * aspect) }} className="mx-auto shrink-0 scroll-mt-28 bg-bg">
      <canvas ref={canvas} role="img" aria-label={label} className="mx-auto block" />
    </div>
  );
}
