import { describe, expect, it } from "vitest";
import { readLimitedBytes, readLimitedText } from "@/lib/body";
import { HttpError } from "@/lib/errors";

const post = (init: RequestInit & { duplex?: "half" }) => new Request("https://school.test/x", { method: "POST", ...init });

function chunked(chunkCount: number, chunkBytes: number) {
  const state = { pulled: 0, cancelled: false };
  const chunk = new TextEncoder().encode("x".repeat(chunkBytes));
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunkCount) return controller.close();
      state.pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, req: post({ body: stream, duplex: "half" }) };
}

describe("readLimitedText", () => {
  it("한도 이하면 본문을 그대로 돌려주고, 본문이 없으면 빈 문자열", async () => {
    expect(await readLimitedText(post({ body: '{"code":"가나"}' }), 4096)).toBe('{"code":"가나"}');
    expect(await readLimitedText(new Request("https://school.test/x", { method: "POST" }), 4096)).toBe("");
  });

  it("정확히 한도만큼은 통과하고 1바이트 넘으면 413", async () => {
    expect(await readLimitedText(post({ body: "a".repeat(100) }), 100)).toHaveLength(100);
    await expect(readLimitedText(post({ body: "a".repeat(101) }), 100)).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
  });

  it("Content-Length가 한도를 넘으면 본문을 읽지 않고 413", async () => {
    const { req } = chunked(10, 1024);
    req.headers.set("content-length", "1000000");
    await expect(readLimitedText(req, 4096)).rejects.toBeInstanceOf(HttpError);
    expect(req.bodyUsed).toBe(false); // 스트림을 열지도 않았다
  });

  it("chunked는 한도를 넘는 순간 끊는다 (나머지를 읽지 않고 스트림을 취소한다)", async () => {
    const { state, req } = chunked(1000, 1024);
    await expect(readLimitedText(req, 4096)).rejects.toMatchObject({ status: 413 });
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(20);
  });

  it("Content-Length가 숫자가 아니어도 스트림 한도로 막는다", async () => {
    const { req } = chunked(100, 1024);
    req.headers.set("content-length", "abc");
    await expect(readLimitedText(req, 4096)).rejects.toMatchObject({ status: 413 });
  });
});

describe("readLimitedBytes", () => {
  it("바이너리를 그대로 돌려주고, 한도를 넘으면 413", async () => {
    const bytes = new Uint8Array([0, 255, 128, 10, 80, 75]);
    expect([...(await readLimitedBytes(post({ body: bytes }), 6))]).toEqual([...bytes]);
    await expect(readLimitedBytes(post({ body: bytes }), 5)).rejects.toMatchObject({ status: 413 });
  });

  it("본문이 없으면 빈 버퍼", async () => {
    expect((await readLimitedBytes(new Request("https://school.test/x", { method: "POST" }), 10)).length).toBe(0);
  });
});
