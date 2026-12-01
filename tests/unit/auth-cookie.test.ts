import { describe, expect, it } from "vitest";
import { clearedCookieHeader, cookieHeader } from "@/modules/auth/cookie";
import { DID_MAX_AGE_SECONDS, didCookie } from "@/modules/auth/device";
import { clearedRememberCookie, rememberCookieHeader } from "@/modules/auth/remember";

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

describe("감싸는 쿠키 함수의 전체 Set-Cookie 문자열", () => {
  const ATTRS = "Path=/; HttpOnly; Secure; SameSite=Lax";

  it("didCookie: 서명 없는 값과 있는 값", () => {
    expect(didCookie("abc")).toBe(`__Host-classroom_did=abc; Max-Age=${DID_MAX_AGE_SECONDS}; ${ATTRS}`);
    expect(didCookie("abc.20000.tag")).toBe(`__Host-classroom_did=abc.20000.tag; Max-Age=31536000; ${ATTRS}`);
  });

  it("rememberCookieHeader · clearedRememberCookie", () => {
    expect(rememberCookieHeader({ value: "sel.val", maxAgeSeconds: 2592000 })).toBe(`__Host-classroom_remember=sel.val; Max-Age=2592000; ${ATTRS}`);
    expect(clearedRememberCookie()).toBe(`__Host-classroom_remember=; Max-Age=0; ${ATTRS}`);
  });
});
