import { afterAll, describe, expect, it } from "vitest";
import { Worker } from "node:worker_threads";
import { TEST_BLOCK_SOURCE } from "@/modules/problems/render";
import { analyzeMarkdown, type AnalyzeResult, createRenderPool, createRenderWorker, MarkdownTimeoutError, renderMarkdownHtml, RenderAbortedError, RenderBusyError, RenderUnavailableError } from "@/modules/problems/render-pool";

// 렌더 풀(ADR 0020 2절). 벽시계 시간 단언은 쓰지 않고, 시간 초과도 입력의 비용(CI 머신의 속도)에 기대지 않는다(ADR 0020 7절):
// 시간 초과는 "막히는 작업"으로 만든다. worker는 NODE_ENV가 test일 때 TEST_BLOCK_SOURCE를 받으면 끝나지 않게 막히고(render-worker.ts), 풀의 시간 제한이 그 worker를 종료한다.
// 시험용 풀은 막히는 글에만 짧은 제한(200ms)을 주고 정상 호출에는 넉넉한 제한을 준다: 막히는 호출은 제한이 얼마든 항상 시간 초과이고 정상 호출은 부하가 커도 시간 초과가 되지 않는다.

const BLOCK = TEST_BLOCK_SOURCE;
const SAFETY_NET = 60_000;
const limits = (request: { source: string }) => (request.source === BLOCK ? 200 : 60_000);

const pools: ReturnType<typeof createRenderPool>[] = [];
const newPool = (options: Parameters<typeof createRenderPool>[0]) => {
  // worker의 첫 시작(모듈 적재)은 부하가 큰 CI에서 10초를 넘을 수 있다: 시작 제한을 시험하는 경우가 아니면 넉넉히 둔다
  const pool = createRenderPool({ startTimeoutMs: 120_000, ...options });
  pools.push(pool);
  return pool;
};
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.destroy()));
});

describe("이벤트 루프: 렌더 중에도 메인 스레드가 막히지 않는다", () => {
  it("막힌 worker가 시간 제한에 걸릴 때까지(기본 풀 1.5초) 10ms 타이머가 계속 돈다", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      await analyzeMarkdown(BLOCK, "none").catch(() => undefined);
    } finally {
      clearInterval(timer);
    }
    // 같은 스레드에서 막히면 틱이 0~1번이다(풀 도입 전 같은 시험이 `*a` × 1만 회로 0을 냈다). worker에서 막히면 메인 스레드는 그대로 돈다.
    expect(ticks).toBeGreaterThanOrEqual(20);
  }, SAFETY_NET);

  it("렌더(읽기 경로)도 같다", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      await renderMarkdownHtml(BLOCK, []);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(20);
  }, SAFETY_NET);
});

describe("시간 제한: 넘으면 worker를 종료하고 다음 호출은 성공한다", () => {
  it("시간 초과는 MarkdownTimeoutError, worker 종료 1회, 다음 호출 성공", async () => {
    const pool = newPool({ size: 1, timeoutMs: limits });
    await expect(pool.run({ op: "analyze", source: BLOCK, images: "none" })).rejects.toBeInstanceOf(MarkdownTimeoutError);
    expect(pool.stats.timeouts).toBe(1);
    expect(pool.stats.spawned).toBe(2); // 처음 worker + 종료 뒤 새로 만든 worker
    const next = await pool.run<AnalyzeResult>({ op: "analyze", source: "# 제목\n\n본문 $x^2$", images: "none" });
    expect(next.html).toContain("<h2>제목</h2>");
    expect(pool.stats.timeouts).toBe(1);
  }, SAFETY_NET);

  it("시간 초과가 연달아 나도 매번 새 worker로 이어진다", async () => {
    const pool = newPool({ size: 1, timeoutMs: limits });
    for (let i = 0; i < 3; i++) await expect(pool.run({ op: "analyze", source: BLOCK, images: "none" })).rejects.toBeInstanceOf(MarkdownTimeoutError);
    expect(pool.stats.timeouts).toBe(3);
    await expect(pool.run({ op: "render", source: "정상", allowed: [] })).resolves.toContain("<p>정상</p>");
  }, SAFETY_NET);

  it("읽기 경로의 렌더는 시간 초과를 던지지 않고 원문을 이스케이프해 돌려준다", async () => {
    const html = await renderMarkdownHtml(BLOCK, []); // 기본 풀(1.5초 제한): 시간 초과 → 폴백
    expect(html).toBe(`<pre><code>${BLOCK}</code></pre>`);
  }, SAFETY_NET);

  it("worker가 힙 한도로 비정상 종료해도 그 호출만 MarkdownTimeoutError로 실패하고 새 worker가 뜬다", async () => {
    // 준비됐다고 알린 뒤 메시지를 받으면 메모리를 끝없이 쓰는 worker(힙 32MB 제한)
    const hog = `const { parentPort } = require("node:worker_threads");
      parentPort.postMessage({ ready: true });
      parentPort.on("message", () => { const keep = []; for (;;) keep.push(new Array(1e6).fill(1)); });`;
    const pool = newPool({ size: 1, timeoutMs: 30_000, createWorker: () => new Worker(hog, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 32 } }) });
    await expect(pool.run({ op: "render", source: "x", allowed: [] })).rejects.toBeInstanceOf(MarkdownTimeoutError);
    expect(pool.stats.timeouts).toBe(0); // 시간 제한이 아니라 힙 한도로 끝났다
    expect(pool.stats.spawned).toBe(2);
  }, SAFETY_NET);
});

describe("대기열 상한", () => {
  it("대기 작업이 상한을 넘으면 기다리지 않고 RenderBusyError, 나머지는 끝까지 처리된다", async () => {
    const pool = newPool({ size: 1, timeoutMs: limits, maxQueue: 2 });
    await pool.run({ op: "render", source: "워밍업", allowed: [] }); // worker가 준비된 상태에서 시작한다
    const slow = pool.run({ op: "analyze", source: BLOCK, images: "none" }); // 실행 중
    const queuedA = pool.run<string>({ op: "render", source: "가", allowed: [] }); // 대기 1
    const queuedB = pool.run<string>({ op: "render", source: "나", allowed: [] }); // 대기 2
    const overflow = pool.run({ op: "render", source: "다", allowed: [] }); // 대기 3 → 거절
    await expect(overflow).rejects.toBeInstanceOf(RenderBusyError);
    await expect(slow).rejects.toBeInstanceOf(MarkdownTimeoutError);
    await expect(queuedA).resolves.toContain("가");
    await expect(queuedB).resolves.toContain("나");
  }, SAFETY_NET);

  it("거절된 호출은 대기열에 남지 않는다(상한이 풀린 뒤 다시 받는다)", async () => {
    const pool = newPool({ size: 1, timeoutMs: limits, maxQueue: 1 });
    await pool.run({ op: "render", source: "워밍업", allowed: [] });
    const slow = pool.run({ op: "analyze", source: BLOCK, images: "none" });
    const queued = pool.run<string>({ op: "render", source: "가", allowed: [] });
    await expect(pool.run({ op: "render", source: "나", allowed: [] })).rejects.toBeInstanceOf(RenderBusyError);
    await slow.catch(() => undefined);
    await queued;
    await expect(pool.run({ op: "render", source: "다", allowed: [] })).resolves.toContain("다");
  }, SAFETY_NET);
});

describe("worker를 띄우지 못하면", () => {
  it("대기 중인 호출은 RenderUnavailableError로 끝나고 무한히 다시 띄우지 않는다", async () => {
    const pool = newPool({ size: 1, createWorker: () => new Worker(new URL("./no-such-worker.mjs", import.meta.url)) });
    await expect(pool.run({ op: "render", source: "x", allowed: [] })).rejects.toBeInstanceOf(RenderUnavailableError);
    expect(pool.stats.spawned).toBe(1);
  }, SAFETY_NET);
});

describe("시험 전용 막힘은 운영 환경에서 받지 않는다", () => {
  it("NODE_ENV가 test가 아닌 worker는 TEST_BLOCK_SOURCE를 평범한 글로 렌더한다", async () => {
    const pool = newPool({
      size: 1,
      timeoutMs: 60_000,
      createWorker: () => new Worker(new URL("../../src/modules/problems/render-worker.ts", import.meta.url), { execArgv: [], env: { ...process.env, NODE_ENV: "production" } }),
    });
    await expect(pool.run({ op: "render", source: BLOCK, allowed: [] })).resolves.toBe("<p><strong>RENDER_WORKER_TEST_BLOCK</strong></p>"); // 평범한 마크다운(굵게)으로 렌더된다
    expect(pool.stats.timeouts).toBe(0);
  }, SAFETY_NET);
});

describe("worker 시작", () => {
  it("제때 준비되지 않으면(ready 없음) 버리고 대기 중인 호출은 RenderUnavailableError로 끝난다", async () => {
    const silent = `setInterval(() => {}, 1000);`; // ready를 알리지 않는 worker
    const pool = newPool({ size: 1, startTimeoutMs: 200, createWorker: () => new Worker(silent, { eval: true }) });
    await expect(pool.run({ op: "render", source: "x", allowed: [] })).rejects.toBeInstanceOf(RenderUnavailableError);
    expect(pool.stats.spawned).toBe(1);
  }, SAFETY_NET);

  it("한 슬롯이 못 떠도 다른 슬롯이 있으면 대기 중인 호출을 실패시키지 않는다", async () => {
    let calls = 0;
    const pool = newPool({
      size: 2,
      timeoutMs: 60_000, // 정상 호출은 부하가 커도 시간 초과가 되지 않게 넉넉히
      createWorker: () => (calls++ === 0 ? new Worker(new URL("./no-such-worker.mjs", import.meta.url)) : createRenderWorker()),
    });
    await expect(pool.run({ op: "render", source: "정상", allowed: [] })).resolves.toContain("<p>정상</p>");
    expect(pool.stats.spawned).toBe(2);
  }, SAFETY_NET);
});

describe("AbortSignal", () => {
  it("대기열에 있던 호출은 빠지고 RenderAbortedError로 끝나며 자리를 돌려준다", async () => {
    const pool = newPool({ size: 1, timeoutMs: limits, maxQueue: 1 });
    await pool.run({ op: "render", source: "워밍업", allowed: [] });
    const slow = pool.run({ op: "analyze", source: BLOCK, images: "none" }); // 실행 중
    const controller = new AbortController();
    const waiting = pool.run({ op: "render", source: "가", allowed: [] }, controller.signal); // 대기 1(상한)
    await expect(pool.run({ op: "render", source: "나", allowed: [] })).rejects.toBeInstanceOf(RenderBusyError); // 자리 없음
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(RenderAbortedError);
    const replacement = pool.run<string>({ op: "render", source: "다", allowed: [] }); // 빠진 자리를 쓴다
    await expect(slow).rejects.toBeInstanceOf(MarkdownTimeoutError);
    await expect(replacement).resolves.toContain("다");
  }, SAFETY_NET);

  it("이미 끊긴 signal은 풀에 넣지 않는다", async () => {
    const pool = newPool({ size: 1 });
    await expect(pool.run({ op: "render", source: "x", allowed: [] }, AbortSignal.abort())).rejects.toBeInstanceOf(RenderAbortedError);
    expect(pool.stats.spawned).toBe(0);
  });

  it("실행 중인 호출도 호출한 쪽은 바로 풀려난다(시간 제한을 기다리지 않는다)", async () => {
    const pool = newPool({ size: 1, timeoutMs: 20_000 });
    await pool.run({ op: "render", source: "워밍업", allowed: [] });
    const controller = new AbortController();
    const running = pool.run({ op: "analyze", source: BLOCK, images: "none" }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(running).rejects.toBeInstanceOf(RenderAbortedError);
    expect(pool.stats.timeouts).toBe(0);
  }, SAFETY_NET);
});

describe("기본 worker 진입점", () => {
  it("createRenderWorker가 만든 worker가 정상 입력을 렌더한다(vitest·tsx에서 .ts를 직접 연다)", async () => {
    const pool = newPool({ size: 1, timeoutMs: 60_000, createWorker: createRenderWorker });
    const result = await pool.run<AnalyzeResult>({ op: "analyze", source: "**굵게**", images: "none" });
    expect(result).toEqual({ violation: null, refs: [], html: "<p><strong>굵게</strong></p>" });
  }, SAFETY_NET);
});

describe("비용 벡터: 네 가지 모두 400(위반·시간 초과) 또는 폴백으로 끝난다", () => {
  const WIDE_TABLE = `|${"a|".repeat(2_500)}\n|${"-|".repeat(2_500)}\n|${"x|".repeat(2_500)}\n`;
  const MACRO = "$\\def\\a{\\a\\a}\\a$";
  const CONTAINERS = "> a\r\r".repeat(5_500);
  const vectors: [string, string, { code?: string; timeout?: true }][] = [
    ["(1) 표·중첩·수식 메모리 폭발: 넓은 표", WIDE_TABLE, { code: "markdown_table_too_large" }],
    ["(2) KaTeX 매크로 확장", MACRO, { code: "markdown_math_macro" }],
    ["(3) 컨테이너와 \\r로 사전 검사 우회", CONTAINERS, { code: "markdown_too_many_blocks" }],
    ["(4) 인라인 강조 제곱 비용(시간 초과 경로: 막히는 작업으로 만든다)", BLOCK, { timeout: true }],
  ];

  it.each(vectors)("%s", async (_label, source, expected) => {
    // 저장·미리보기 경로: 위반 코드 또는 시간 초과(→ 400 markdown_too_expensive)
    const saved = await analyzeMarkdown(source, "referenced").then(
      (result) => ({ violation: result.violation?.code ?? null }),
      (error: unknown) => ({ error }),
    );
    if (expected.timeout) expect(saved).toEqual({ error: expect.any(MarkdownTimeoutError) });
    else expect(saved).toEqual({ violation: expected.code });
    // 읽기 경로: 던지지 않고 원문 폴백(이스케이프한 코드 블록)
    const html = await renderMarkdownHtml(source, []);
    expect(html.startsWith("<pre><code>")).toBe(true);
    expect(html).not.toMatch(/<(table|blockquote|span class="katex)/);
  }, SAFETY_NET);
});
