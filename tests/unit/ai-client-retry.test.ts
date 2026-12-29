import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { AiNotBilledError, connectGuardedFetch, createAnthropicClient, RETRY_JITTER_MS, type AiStreamEvent } from "@/modules/ai/client";

// 이슈 264: 헤더로 온 429·529만 한 번 다시 보낸다(ADR 0024 3절). 가짜 서버만 쓴다.
type Reply = (res: ServerResponse) => void;

const reject = (status: number, headers: Record<string, string> = {}, errorCode?: string): Reply => (res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  const details = errorCode ? { details: { error_code: errorCode } } : {};
  res.end(JSON.stringify({ type: "error", error: { type: status === 529 ? "overloaded_error" : "rate_limit_error", message: "거절", ...details } }));
};
const answer: Reply = (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
};
const hang: Reply = () => {};

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** replies를 차례로 돌려준다(마지막 것을 되풀이). arrivals는 요청이 도착한 시각(ms)이다. */
async function fake(replies: Reply[], options: { deadlineMs?: number; jitterMs?: number } = {}) {
  const arrivals: number[] = [];
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      arrivals.push(performance.now());
      replies[Math.min(arrivals.length, replies.length) - 1](res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sdk = new Anthropic({ apiKey: "test-key", baseURL, maxRetries: 0, fetch: connectGuardedFetch() });
  const client = createAnthropicClient(sdk, options.deadlineMs ?? 10_000, options.jitterMs ?? 0);
  const run = async () => {
    const events: AiStreamEvent[] = [];
    for await (const event of client.stream({ system: [], messages: [{ role: "user", content: "질문" }], maxTokens: 10 })) events.push(event);
    return events;
  };
  return { arrivals, run };
}

describe("429·529 다시 시도", () => {
  it.each([429, 529])("%i 뒤 retry-after만큼 기다려 한 번 다시 보내고 답을 받는다", async (status) => {
    const { arrivals, run } = await fake([reject(status, { "retry-after": "1" }), answer]);
    expect(await run()).toEqual([{ type: "end" }]);
    expect(arrivals).toHaveLength(2);
    expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(990);
  });

  it("두 번 거절되면 더 보내지 않고 청구되지 않은 실패다", async () => {
    const { arrivals, run } = await fake([reject(529, { "retry-after": "0" })]);
    await expect(run()).rejects.toBeInstanceOf(AiNotBilledError);
    expect(arrivals).toHaveLength(2);
  });

  it.each([
    ["월 한도 429", reject(429, { "retry-after": "0" }, "enforced_spend_limit_reached")],
    ["x-should-retry: false", reject(429, { "retry-after": "0", "x-should-retry": "false" })],
    ["retry-after가 상한(5초) 초과", reject(429, { "retry-after": "6" })],
    ["500", reject(500)],
  ])("%s는 다시 보내지 않는다", async (_name, reply) => {
    const { arrivals, run } = await fake([reply, answer]);
    await expect(run()).rejects.toBeInstanceOf(AiNotBilledError);
    expect(arrivals).toHaveLength(1);
  });

  it("기다리는 중에 전체 마감이 오면 다시 보내지 않고 처음 거절을 알린다", async () => {
    const { arrivals, run } = await fake([reject(429, { "retry-after": "5" }), answer], { deadlineMs: 300 });
    const started = performance.now();
    await expect(run()).rejects.toBeInstanceOf(AiNotBilledError);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(arrivals).toHaveLength(1);
  });

  it("두 번째 시도가 응답 없이 같은 마감에 걸리면 도착했을 수 있는 실패다", async () => {
    const { arrivals, run } = await fake([reject(429, { "retry-after": "0" }), hang], { deadlineMs: 400 });
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AiNotBilledError);
    expect(arrivals).toHaveLength(2);
  });

  it("30명이 한꺼번에 거절돼도 다시 보내는 시각이 흩어진다(retry-after 1초 + 0~3초)", async () => {
    const { arrivals, run } = await fake([...Array<Reply>(30).fill(reject(429, { "retry-after": "1" })), answer], { jitterMs: RETRY_JITTER_MS });
    await Promise.all(Array.from({ length: 30 }, run));
    expect(arrivals).toHaveLength(60);
    const retries = arrivals.slice(30).map((at) => at - arrivals[29]);
    expect(Math.min(...retries)).toBeGreaterThan(800);
    expect(Math.max(...retries)).toBeLessThan(5000);
    expect(Math.max(...retries) - Math.min(...retries)).toBeGreaterThan(1500);
  }, 15_000);
});
