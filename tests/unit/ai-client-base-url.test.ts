import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBaseUrl } from "@/modules/ai/client";

// 운영에서 ANTHROPIC_BASE_URL이 외부 호스트면 무시한다(키가 다른 서버로 가지 않게). loopback은 E2E 가짜 서버용이라 통과한다.
afterEach(() => vi.restoreAllMocks());
const prod = (url?: string) => ({ NODE_ENV: "production", ...(url ? { ANTHROPIC_BASE_URL: url } : {}) }) as NodeJS.ProcessEnv;

describe("resolveBaseUrl", () => {
  it("운영에서 외부 호스트는 무시하고 공식 주소를 쓰며, 경고에 값을 싣지 않는다", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveBaseUrl(prod("https://evil.example.com/v1"))).toBe("https://api.anthropic.com");
    expect(resolveBaseUrl(prod("not a url"))).toBe("https://api.anthropic.com");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("evil");
  });

  it("운영에서도 loopback(127.0.0.1·localhost·::1)은 그대로 통과한다", () => {
    for (const url of ["http://127.0.0.1:4010", "http://localhost:4010", "http://[::1]:4010"]) expect(resolveBaseUrl(prod(url))).toBeUndefined();
  });

  it("값이 없거나 운영이 아니면 손대지 않는다", () => {
    expect(resolveBaseUrl(prod())).toBeUndefined();
    expect(resolveBaseUrl({ NODE_ENV: "development", ANTHROPIC_BASE_URL: "https://evil.example.com" } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(resolveBaseUrl({ ANTHROPIC_BASE_URL: "https://evil.example.com" } as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
