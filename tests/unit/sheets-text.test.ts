import { describe, expect, it } from "vitest";
import { hasUnsafeChar } from "@/modules/sheets/text";

// text.ts는 브라우저(편집기)도 가져오므로 lookbehind 없이 코드 유닛을 훑는다(Safari 16.4 미만 SyntaxError 방지). 동작은 정규식 때와 같아야 한다.
describe("hasUnsafeChar", () => {
  it("보통 글자·한글·짝이 맞는 서로게이트(이모지)는 안전하다", () => {
    for (const s of ["", "abc", "한글 수학", "😀", "a😀b", "𠮷"]) expect(hasUnsafeChar(s), s).toBe(false);
  });
  it("NUL은 어디 있든 안전하지 않다", () => {
    for (const s of ["\u0000", "a\u0000", "\u0000a", "a\u0000b"]) expect(hasUnsafeChar(s)).toBe(true);
  });
  it("짝 없는 서로게이트는 앞·뒤·가운데·문자열 끝 모두 안전하지 않다", () => {
    for (const s of ["\ud800", "a\ud800", "\ud800a", "\udc00", "a\udc00", "\udc00a", "\ud800\ud800", "\udc00\ud800", "😀\ud800", "\udc00😀"]) {
      expect(hasUnsafeChar(s), JSON.stringify(s)).toBe(true);
    }
  });
});
