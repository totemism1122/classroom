import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { escapedSource } from "./render";
import type { AnalyzeResult, WorkerReply, WorkerRequest } from "./render-worker.ts";

// 마크다운 렌더 worker 풀(ADR 0020 2절). inspectMarkdown·renderMarkdown은 입력에 따라 수 초가 걸릴 수 있어 메인 이벤트 루프에서 돌리지 않는다.
// 호출마다 시간 제한을 두고, 넘으면 그 worker를 종료하고 새로 만든다. 대기열이 넘치면 기다리지 않고 거절한다.

export type { AnalyzeResult };

/** 시간 제한을 넘었거나 worker가 비정상 종료(오류·힙 한도)했다. 이 입력은 너무 비싸다. */
export class MarkdownTimeoutError extends Error {
  constructor(message = "마크다운 처리 시간이 제한을 넘었습니다.") {
    super(message);
    this.name = "MarkdownTimeoutError";
  }
}
/** 대기열이 가득 찼다. 잠시 뒤 다시 시도하면 된다. */
export class RenderBusyError extends Error {
  constructor() {
    super("렌더 대기열이 가득 찼습니다.");
    this.name = "RenderBusyError";
  }
}
/** worker를 띄우지 못했다(환경 문제). */
export class RenderUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("렌더 worker를 시작하지 못했습니다.", { cause });
    this.name = "RenderUnavailableError";
  }
}

/** 호출한 쪽이 요청을 끊어(AbortSignal) 대기열에서 빠졌다. */
export class RenderAbortedError extends Error {
  constructor() {
    super("렌더 요청이 취소되었습니다.");
    this.name = "RenderAbortedError";
  }
}

/** 호출당 시간 제한(ms). 근거는 ADR 0020 2절. */
export const RENDER_TIME_LIMIT_MS = 1_500;
/** worker가 이 시간 안에 준비(ready)되지 않으면 못 뜬 것으로 보고 버린다. */
export const RENDER_START_TIMEOUT_MS = 10_000;
/** 기다리는 작업 상한. 넘으면 RenderBusyError. */
export const RENDER_MAX_QUEUE = 8;
/** worker 하나의 힙 상한(MB). 메모리를 다 쓰는 입력은 서버가 아니라 그 worker만 죽인다. */
const WORKER_HEAP_MB = 256;

const defaultSize = () => Math.min(4, Math.max(1, availableParallelism()));
/** 기본 풀의 크기(CPU 수를 1~4로 자른 값). 지연 채움이 동시에 쓰는 worker 수를 정하는 데 쓴다. */
export const RENDER_POOL_SIZE = defaultSize();

export function createRenderWorker(): Worker {
  // `new Worker(new URL(...))`가 번들러(Turbopack)가 worker를 따로 묶는 형태다. 이 한 줄의 모양을 바꾸지 않는다.
  // execArgv: []는 부모의 Node 옵션(tsx의 `--import tsx` 로더 등)을 물려받지 않게 한다. 번들러가 만든 JS이거나 Node가 직접 여는 .ts라 로더가 필요 없고, 로더가 붙으면 worker가 시작이 느리고 프로세스가 끝나지 못한다.
  return new Worker(new URL("./render-worker.ts", import.meta.url), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
}

type RequestBody = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, "id"> : never) : never;
type Settle = { resolve: (value: AnalyzeResult | string) => void; reject: (error: Error) => void };
type Queued = Settle & { body: RequestBody };
type Slot = {
  worker: Worker;
  ready: boolean;
  /** 준비(ready)까지의 제한 타이머 */
  startTimer: NodeJS.Timeout | null;
  /** 실행 중인 작업과 그 시간 제한 타이머 */
  running: (Settle & { id: number; timer: NodeJS.Timeout }) | null;
};

/** timeoutMs는 숫자 하나이거나 요청마다 정하는 함수다(시험이 막히는 글만 짧게, 정상 호출은 넉넉하게 두려고 한다. 운영은 숫자 하나). */
export type RenderPoolOptions = { size?: number; timeoutMs?: number | ((request: { source: string }) => number); startTimeoutMs?: number; maxQueue?: number; createWorker?: () => Worker };

export function createRenderPool(options: RenderPoolOptions = {}) {
  const size = options.size ?? defaultSize();
  const configured = options.timeoutMs ?? RENDER_TIME_LIMIT_MS;
  const limitOf = typeof configured === "function" ? configured : () => configured;
  const startTimeoutMs = options.startTimeoutMs ?? RENDER_START_TIMEOUT_MS;
  const maxQueue = options.maxQueue ?? RENDER_MAX_QUEUE;
  const createWorker = options.createWorker ?? createRenderWorker;
  const slots: Slot[] = [];
  const queue: Queued[] = [];
  let nextId = 1;
  /** 시험용 관측값: 시간 초과로 worker를 종료한 횟수, 지금까지 띄운 worker 수, 받은 호출 수(대기열 초과로 거절된 호출 포함) */
  const stats = { timeouts: 0, spawned: 0, runs: 0 };

  /**
   * 일하는 중(뜨는 중이거나 작업을 실행 중)에만 worker가 프로세스를 붙잡는다. 놀고 있는 worker 때문에 프로세스가 끝나지 못하는 일이 없게 하고(스크립트·시험),
   * 요청을 기다리는 동안에는 프로세스가 먼저 끝나지 않게 한다. 'message' 리스너가 포트를 ref하므로 리스너를 단 뒤에, 상태가 바뀔 때마다 부른다.
   */
  function keepAliveWhileBusy(slot: Slot): void {
    if (!slot.ready || slot.running) slot.worker.ref();
    else slot.worker.unref();
  }

  /** 새 worker를 띄워 슬롯으로 등록한다. 준비(ready 메시지)되기 전에는 작업을 받지 않는다. */
  function spawn(): Slot {
    const worker = createWorker();
    stats.spawned++;
    const slot: Slot = { worker, ready: false, startTimer: null, running: null };
    slots.push(slot);
    slot.startTimer = setTimeout(() => retire(slot, new Error("worker가 제때 준비되지 않았습니다.")), startTimeoutMs);
    slot.startTimer.unref();
    worker.on("message", (reply: WorkerReply) => {
      if ("ready" in reply) {
        if (slot.startTimer) clearTimeout(slot.startTimer);
        slot.startTimer = null;
        slot.ready = true;
        keepAliveWhileBusy(slot);
        pump();
        return;
      }
      const running = slot.running;
      if (!running || running.id !== reply.id) return;
      clearTimeout(running.timer);
      slot.running = null;
      keepAliveWhileBusy(slot);
      if ("error" in reply) running.reject(new Error(reply.error));
      else running.resolve(reply.result);
      pump();
    });
    const died = (cause: unknown) => retire(slot, cause);
    worker.on("error", died); // 힙 한도(ERR_WORKER_OUT_OF_MEMORY)·처리되지 않은 예외
    worker.on("exit", () => died(undefined));
    keepAliveWhileBusy(slot);
    return slot;
  }

  /**
   * 슬롯의 worker를 더 쓰지 않는다. 실행 중이던 작업은 실패시키고, 준비된 슬롯이었으면 새로 띄운다.
   * 준비되지 못한 슬롯은 다시 띄우지 않고(다음 호출이 채운다), 다른 슬롯이 하나도 없을 때만 대기열을 실패시킨다.
   */
  function retire(slot: Slot, cause: unknown): void {
    const index = slots.indexOf(slot);
    if (index < 0) return; // 이미 정리됨(시간 초과 종료 뒤의 exit 이벤트)
    slots.splice(index, 1);
    if (slot.startTimer) clearTimeout(slot.startTimer);
    slot.startTimer = null;
    if (slot.running) {
      clearTimeout(slot.running.timer);
      slot.running.reject(new MarkdownTimeoutError("렌더 worker가 비정상 종료했습니다."));
      slot.running = null;
    }
    void slot.worker.terminate();
    if (slot.ready) {
      spawn();
    } else if (slots.length === 0) {
      // 뜨지도 못했고 일을 넘길 다른 worker(준비됐거나 뜨는 중)도 없다: 기다리던 작업을 모두 실패시키고, 다음 호출이 다시 시도한다(무한 재생성 루프를 만들지 않는다).
      for (const queued of queue.splice(0)) queued.reject(new RenderUnavailableError(cause));
    }
    pump();
  }

  /** 시간 제한: 그 worker를 종료하고 새로 만든다. */
  function expire(slot: Slot): void {
    const running = slot.running;
    if (!running) return;
    stats.timeouts++;
    slot.running = null;
    running.reject(new MarkdownTimeoutError());
    slots.splice(slots.indexOf(slot), 1);
    void slot.worker.terminate();
    spawn();
  }

  function pump(): void {
    for (const slot of slots) {
      if (queue.length === 0) return;
      if (!slot.ready || slot.running) continue;
      const task = queue.shift()!;
      const id = nextId++;
      slot.running = { id, resolve: task.resolve, reject: task.reject, timer: setTimeout(() => expire(slot), limitOf(task.body)) };
      slot.running.timer.unref();
      keepAliveWhileBusy(slot);
      slot.worker.postMessage({ ...task.body, id } as WorkerRequest);
    }
  }

  /**
   * signal이 끊기면(클라이언트가 떠남) 대기열에 있던 작업은 빠지고 RenderAbortedError로 끝난다. 이미 실행 중인 작업은 시간 제한까지 돌지만 호출한 쪽은 바로 풀려난다.
   */
  function run<T extends AnalyzeResult | string>(body: RequestBody, signal?: AbortSignal): Promise<T> {
    stats.runs++;
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(new RenderAbortedError());
      const onAbort = () => {
        const index = queue.indexOf(task);
        if (index >= 0) queue.splice(index, 1);
        reject(new RenderAbortedError());
      };
      const task: Queued = {
        body,
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value as T);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      while (slots.length < size) spawn();
      queue.push(task);
      pump();
      if (queue.length > maxQueue) {
        queue.splice(queue.indexOf(task), 1);
        task.reject(new RenderBusyError());
      }
    });
  }

  /** 모든 worker를 끝낸다(시험 정리용). 실행 중·대기 중인 작업은 실패한다. */
  async function destroy(): Promise<void> {
    for (const queued of queue.splice(0)) queued.reject(new RenderUnavailableError());
    const closing = slots.splice(0);
    for (const slot of closing) {
      if (slot.startTimer) clearTimeout(slot.startTimer);
      if (slot.running) clearTimeout(slot.running.timer);
      slot.running?.reject(new RenderUnavailableError());
      slot.running = null;
    }
    await Promise.all(closing.map((slot) => slot.worker.terminate()));
  }

  return { run, destroy, stats };
}

export type RenderPool = ReturnType<typeof createRenderPool>;

const pool = createRenderPool({ size: RENDER_POOL_SIZE });

/** 기본 풀의 관측값(시험이 "학생 읽기가 렌더를 부르지 않았다"를 호출 수로 확인한다) */
export const renderPoolStats: Readonly<RenderPool["stats"]> = pool.stats;

/**
 * 저장·미리보기용 분석: 비용 상한 검사, 참조한 그림, 렌더 결과(그림은 자리표시자)를 worker에서 한 번에 얻는다.
 * images "referenced"는 글이 참조한 그림을 모두 허용하고(문항: 저장이 problem_images로 등록하거나 400이다), "none"은 그림을 모두 지운다(자료).
 * 시간 초과는 MarkdownTimeoutError, 대기열 초과는 RenderBusyError, 요청이 끊기면 RenderAbortedError로 던진다(호출한 쪽이 400·503으로 바꾼다).
 */
export function analyzeMarkdown(source: string, images: "referenced" | "none", signal?: AbortSignal): Promise<AnalyzeResult> {
  return pool.run<AnalyzeResult>({ op: "analyze", source, images }, signal);
}

/**
 * 읽기 경로의 채움·백필용 렌더. allowedBlobIds의 그림만 자리표시자로 남긴다.
 * 시간 초과·비정상 종료는 던지지 않고 원문을 이스케이프해 돌려준다(0018 7절의 폴백). 대기열 초과(RenderBusyError)는 던진다.
 */
export async function renderMarkdownHtml(source: string, allowedBlobIds: string[]): Promise<string> {
  try {
    return await pool.run<string>({ op: "render", source, allowed: allowedBlobIds });
  } catch (error) {
    if (error instanceof MarkdownTimeoutError) return escapedSource(source);
    throw error;
  }
}
