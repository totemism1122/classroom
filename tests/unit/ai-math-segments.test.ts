import { describe, expect, it } from "vitest";
import { MATH_LIMITS, splitMath } from "@/components/ai/math-segments";

// 이슈 308: AI 답에서 수식 구간만 가른다. 나머지는 글자 그대로다.

const formulas = (text: string) => splitMath(text).flatMap((s) => (s.tex === null ? [] : [{ tex: s.tex, display: s.display }]));
const rebuilt = (text: string) => splitMath(text).map((s) => s.raw).join("");

describe("splitMath", () => {
  it("$, $$, \\( \\), \\[ \\]를 수식으로 보고 원문은 하나도 잃지 않는다", () => {
    const text = "식 $x+1=3$에서 $$x=2$$ 그리고 \\(a^2\\), \\[\\frac{1}{2}\\] 끝";
    expect(formulas(text)).toEqual([
      { tex: "x+1=3", display: false },
      { tex: "x=2", display: true },
      { tex: "a^2", display: false },
      { tex: "\\frac{1}{2}", display: true },
    ]);
    expect(rebuilt(text)).toBe(text);
  });

  it.each([
    "가격은 $5이고 할인하면 $3입니다.",
    "$5에서 $10 사이",
    "$5, $10, $15",
    "$5-$10",
    "$ x $",
    "\\$x\\$",
    "$5달러이고 다른 것은 7$",
    "한 줄 $x\n다음 줄 y$",
    "`$x$`는 코드",
    "```\n$x$\n```",
    "아직 닫히지 않은 $x+1",
    "아직 닫히지 않은 $$x+1",
    "\\(x",
    "```\n$x$ 닫히지 않은 코드",
    "$$  $$",
  ])("금액·코드·닫히지 않은 구간은 글자 그대로다: %s", (text) => {
    expect(formulas(text)).toEqual([]);
    expect(rebuilt(text)).toBe(text);
  });

  it("금액 뒤의 수식은 그린다", () => {
    expect(formulas("$5를 내면 $x$개")).toEqual([{ tex: "x", display: false }]);
  });

  it("\\text 안의 한글은 수식이다", () => {
    expect(formulas("$\\text{넓이}=ab$")).toEqual([{ tex: "\\text{넓이}=ab", display: false }]);
  });

  it.each(["\\def\\a{x}\\a", "\\newcommand{\\a}{x}", "\\href{javascript:alert(1)}{x}", "\\url{https://example.com}", "\\includegraphics{a.png}", "\\htmlData{a=b}{x}", "\\htmlClass{a}{x}"])(
    "매크로 정의와 trust 명령이 든 수식은 그리지 않는다: %s",
    (tex) => {
      const text = `$${tex}$ 와 $$${tex}$$`;
      expect(formulas(text)).toEqual([]);
      expect(rebuilt(text)).toBe(text);
    },
  );

  it("수식 하나의 길이, 답 하나의 수식 글자 합과 개수에 상한이 있다", () => {
    expect(formulas(`$${"x".repeat(MATH_LIMITS.maxFormulaChars)}$`)).toHaveLength(1);
    expect(formulas(`$${"x".repeat(MATH_LIMITS.maxFormulaChars + 1)}$`)).toHaveLength(0);
    const long = `$${"x".repeat(MATH_LIMITS.maxFormulaChars)}$ `.repeat(Math.floor(MATH_LIMITS.maxTotalChars / MATH_LIMITS.maxFormulaChars) + 2);
    expect(formulas(long)).toHaveLength(Math.floor(MATH_LIMITS.maxTotalChars / MATH_LIMITS.maxFormulaChars));
    expect(formulas("$x$ ".repeat(MATH_LIMITS.maxFormulas + 5))).toHaveLength(MATH_LIMITS.maxFormulas);
    expect(rebuilt(long)).toBe(long);
  });

  it("닫히지 않는 표지가 잔뜩 있어도 빨리 끝난다", () => {
    const text = "\\( $x \\[ ".repeat(5_000);
    const started = performance.now();
    expect(rebuilt(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
