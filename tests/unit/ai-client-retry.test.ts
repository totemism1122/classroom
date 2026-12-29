import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { AiNotBilledError, getAiClient } from "@/modules/ai/client";

// 이슈 253: SDK가 몰래 다시 보내면 청구될 수 있는 요청 중 하나만 센다. 앱 클라이언트는 한 번만 보낸다.
it("앱 클라이언트는 과부하(529)에도 다시 보내지 않고 청구되지 않은 실패로 알린다", async () => {
  let received = 0;
  const server = createServer((_req, res) => {
    received++;
    res.writeHead(529, { "content-type": "application/json", "retry-after": "0" });
    res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "과부하" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  try {
    const stream = getAiClient().stream({ system: [], messages: [{ role: "user", content: "질문" }], maxTokens: 10 });
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(AiNotBilledError);
    expect(received).toBe(1);
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
});
