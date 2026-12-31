import { describe, expect, it } from "vitest";
import { withJosa } from "@/lib/josa";

// 이슈 331: 낱말의 받침에 맞는 조사 하나만 붙인다.
describe("withJosa", () => {
  it.each([
    ["수행평가", "을/를", "수행평가를"],
    ["AI 질문", "을/를", "AI 질문을"],
    ["자료", "은/는", "자료는"],
    ["풀이", "은/는", "풀이는"],
    ["이름", "은/는", "이름은"],
    ["본문", "이/가", "본문이"],
    ["공개 여부", "은/는", "공개 여부는"],
  ] as const)("%s + %s = %s", (word, pair, expected) => {
    expect(withJosa(word, pair)).toBe(expected);
  });
});
