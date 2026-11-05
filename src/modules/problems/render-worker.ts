import { parentPort } from "node:worker_threads";
import { imagePlaceholder, inspectMarkdown, renderMarkdown, TEST_BLOCK_SOURCE } from "./render.ts"; // 확장자: 번들러 없이 Node가 직접 실행하는 환경(vitest·tsx)에서도 읽혀야 한다(ADR 0020 2절)

// 렌더 worker의 진입점(ADR 0020). render.ts의 순수 함수를 worker 스레드에서 호출한다. 메시지는 render-pool.ts가 보낸다.
// 이 파일은 풀이 `new Worker(new URL("./render-worker.ts", import.meta.url))`로만 연다.

export type WorkerRequest =
  | { id: number; op: "analyze"; source: string; images: "referenced" | "none" }
  | { id: number; op: "render"; source: string; allowed: string[] };

/** 저장·미리보기가 쓰는 한 번의 분석: 비용 상한 검사 + 참조한 그림 + 렌더 결과(그림은 자리표시자). 위반이면 html은 빈 문자열. */
export type AnalyzeResult = ReturnType<typeof inspectMarkdown> & { html: string };

export type WorkerReply = { ready: true } | { id: number; result: AnalyzeResult | string } | { id: number; error: string };

/** 허용된 blob만 자리표시자로 바꾼다(나머지는 렌더러가 이미지를 지운다). 실제 주소는 응답 때 채운다. */
const placeholders = (allowed: Set<string>) => (blobId: string) => (allowed.has(blobId) ? imagePlaceholder(blobId) : null);

/** 시험 전용(NODE_ENV가 "test"일 때만): 신호가 오지 않는 동기 대기로 스레드를 막는다. 풀의 시간 제한이 이 worker를 종료한다. */
function blockForever(): never {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(gate, 0, 0);
}

async function handle(request: WorkerRequest): Promise<AnalyzeResult | string> {
  if (process.env.NODE_ENV === "test" && request.source === TEST_BLOCK_SOURCE) blockForever();
  if (request.op === "render") return renderMarkdown(request.source, placeholders(new Set(request.allowed)));
  const inspected = inspectMarkdown(request.source);
  if (inspected.violation) return { ...inspected, html: "" };
  const allowed = new Set(request.images === "referenced" ? inspected.refs : []);
  return { ...inspected, html: await renderMarkdown(request.source, placeholders(allowed)) };
}

const port = parentPort!;
port.on("message", (request: WorkerRequest) => {
  handle(request).then(
    (result) => port.postMessage({ id: request.id, result } satisfies WorkerReply),
    (error: unknown) => port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies WorkerReply),
  );
});
port.postMessage({ ready: true } satisfies WorkerReply);
