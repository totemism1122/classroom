import { describe, expect, it } from "vitest";
import { clearedCookieHeader, cookieHeader } from "@/modules/auth/cookie";

// 모든 인증 쿠키(세션·did·remember·교사 기기)가 같은 속성 문자열을 쓴다. 바이트 단위로 고정한다.
describe("cookieHeader", () => {
  it("이름=값; Max-Age; Path=/; HttpOnly; Secure; SameSite=Lax 순서 그대로", () => {
    expect(cookieHeader("__Host-x", "abc", 43200)).toBe("__Host-x=abc; Max-Age=43200; Path=/; HttpOnly; Secure; SameSite=Lax");
  });
});

describe("clearedCookieHeader", () => {
  it("값이 비고 Max-Age=0이며 나머지 속성은 같다", () => {
    expect(clearedCookieHeader("__Host-x")).toBe("__Host-x=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  });
});
