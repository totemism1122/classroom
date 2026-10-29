import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_MAX_FAILURES,
  IP_MAX_FAILURES,
  LOCK_MS,
  WINDOW_MS,
  limitKey,
} from "@/modules/auth/rate-limit";
import { MIN_SECRET_BYTES } from "@/modules/auth/secret";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

afterEach(() => vi.unstubAllEnvs());

describe("rate limit 상수 (ADR 0012)", () => {
  it("기기 5회 · IP 200회 · 창 15분 · 잠금 15분", () => {
    expect([DEVICE_MAX_FAILURES, IP_MAX_FAILURES, WINDOW_MS, LOCK_MS]).toEqual([5, 200, 15 * 60_000, 15 * 60_000]);
  });
});

describe("limitKey = HMAC-SHA256(SESSION_SECRET, kind:value)", () => {
  it("같은 입력은 같은 64자 hex, 종류나 값이 다르면 다른 키이고 원문이 드러나지 않는다", () => {
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
    const key = limitKey("student:ip", "203.0.113.7");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(limitKey("student:ip", "203.0.113.7")).toBe(key);
    expect(limitKey("student:did", "203.0.113.7")).not.toBe(key);
    expect(limitKey("student:ip", "203.0.113.8")).not.toBe(key);
    expect(key).not.toContain("203");
  });

  it("비밀이 다르면 키도 다르다", () => {
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
    const a = limitKey("student:ip", "x");
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET + "-other");
    expect(limitKey("student:ip", "x")).not.toBe(a);
  });

  it("SESSION_SECRET이 없거나 32바이트 미만이면 throw", () => {
    vi.stubEnv("SESSION_SECRET", "");
    expect(() => limitKey("k", "v")).toThrow(/SESSION_SECRET/);
    vi.stubEnv("SESSION_SECRET", undefined);
    expect(() => limitKey("k", "v")).toThrow(/SESSION_SECRET/);
    vi.stubEnv("SESSION_SECRET", "a".repeat(MIN_SECRET_BYTES - 1));
    expect(() => limitKey("k", "v")).toThrow(/32/);
    vi.stubEnv("SESSION_SECRET", "a".repeat(MIN_SECRET_BYTES));
    expect(() => limitKey("k", "v")).not.toThrow();
  });
});
