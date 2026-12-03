import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { createAnthropicClient, REQUEST_DEADLINE_MS } from "@/modules/ai/client";

// 스트림 전체 마감(이슈 150): SDK timeout은 헤더까지만 재므로, 본문이 멈춰도 마감에 끊기도록 요청에 AbortSignal을 건다.
const request = { system: [], messages: [{ role: "user" as const, content: "질문" }], maxTokens: 10 };

type Create = (body: unknown, options?: { signal?: AbortSignal }) => Promise<AsyncIterable<unknown>>;
const sdkWith = (create: Create) => ({ messages: { create } }) as unknown as Anthropic;

describe("요청 전체 마감", () => {
  it("요청마다 마감 신호를 넘기고 기본 마감은 60초다", async () => {
    let seen: AbortSignal | undefined;
    const client = createAnthropicClient(
      sdkWith(async (_body, options) => {
        seen = options?.signal;
        return (async function* () {})();
      }),
    );
    for await (const _ of client.stream(request)) void _;
    expect(REQUEST_DEADLINE_MS).toBe(60_000);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
  });

  it("본문이 멈춰도 마감에 닿으면 스트림이 오류로 끝난다", async () => {
    const client = createAnthropicClient(
      sdkWith(async (_body, options) =>
        (async function* () {
          yield { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } };
          await new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
        })(),
      ),
      30,
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const event of client.stream(request)) seen.push(event.type);
      })(),
    ).rejects.toThrow("aborted");
    expect(seen).toEqual(["usage"]);
  });
});
