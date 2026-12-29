import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { expect, it, vi } from "vitest";
import { AiNotBilledError, connectGuardedFetch, createAnthropicClient, getAiClient, type AiClient } from "@/modules/ai/client";

const request = { system: [], messages: [{ role: "user" as const, content: "질문" }], maxTokens: 10 };
const first = (client: AiClient) => client.stream(request)[Symbol.asyncIterator]().next();

// 이슈 253: SDK가 몰래 다시 보내면 청구될 수 있는 요청 중 하나만 센다. 앱 클라이언트는 한 번만 보낸다.
it("앱 클라이언트는 과부하(529)에 앱 규칙으로 한 번만 더 보내고(SDK 재시도 없음) 청구되지 않은 실패로 알린다", async () => {
  let received = 0;
  const server = createServer((_req, res) => {
    received++;
    res.writeHead(529, { "content-type": "application/json", "retry-after": "0" });
    res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "과부하" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    await expect(first(getAiClient())).rejects.toBeInstanceOf(AiNotBilledError);
    expect(received).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    server.close();
  }
});

// SDK는 연결 시간 초과를 cause 없는 APIConnectionTimeoutError로 바꾼다. 그 전에 fetch 단계에서 가려야 한다.
const failingWith = (code: string, name: string) => {
  const fetch = async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { name, code }) });
  };
  return createAnthropicClient(new Anthropic({ apiKey: "test-key", maxRetries: 0, fetch: connectGuardedFetch(fetch) }));
};

it.each([
  ["UND_ERR_CONNECT_TIMEOUT", "ConnectTimeoutError"],
  ["ECONNREFUSED", "Error"],
  ["CERT_HAS_EXPIRED", "Error"],
])("보내기 전의 연결 실패(%s)는 청구되지 않은 실패다", async (code, name) => {
  await expect(first(failingWith(code, name))).rejects.toBeInstanceOf(AiNotBilledError);
});

it("보낸 뒤에도 날 수 있는 연결 오류(ECONNRESET)는 청구되지 않은 실패로 보지 않는다", async () => {
  const error = await first(failingWith("ECONNRESET", "Error")).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(AiNotBilledError);
});
