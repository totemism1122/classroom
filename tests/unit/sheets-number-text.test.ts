import { describe, expect, it } from "vitest";
import { numberText, parseNumberText, parseScoreText } from "@/modules/sheets/number-text";

describe("parseScoreText", () => {
  it("빈 글은 지움(null)이다", () => {
    expect(parseScoreText("")).toBeNull();
    expect(parseScoreText("  ")).toBeNull();
  });
  it("0 이상 상한 이하, 소수 둘째 자리까지를 수로 바꾼다", () => {
    for (const [text, n] of [["1.05", 1.05], ["0.05", 0.05], ["10.0", 10], ["1.", 1], ["0", 0], ["99999.99", 99999.99]] as const) expect(parseScoreText(text)).toBe(n);
  });
  it("잘못된 글은 지움이 아니라 undefined다", () => {
    for (const text of ["-", ".", "abc", "-1", "1.005", "100000", "Infinity", "1,5"]) expect(parseScoreText(text)).toBeUndefined();
  });
});

describe("parseNumberText", () => {
  const column = { key: "n", label: "가산점", type: "number", min: 0, max: 20 } as const;
  it("서버와 같은 규칙(min·max)으로 검사한다", () => {
    expect(parseNumberText(column, "")).toEqual({ ok: true, value: null });
    expect(parseNumberText(column, "10.0")).toEqual({ ok: true, value: 10 });
    for (const text of ["-", "25", "-1"]) expect(parseNumberText(column, text).ok).toBe(false);
  });
});

it("numberText: 없는 점수는 빈 글이다", () => {
  expect(numberText(null)).toBe("");
  expect(numberText(1.05)).toBe("1.05");
});
