import { definesMacro } from "@/lib/tex-macros";

// AI 답에서 수식 구간만 가른다(이슈 308). 마크다운·HTML은 해석하지 않으며, 수식이 아닌 곳은 원문 그대로다.
// 수식 표지: `$…$`(한 줄), `$$…$$`, `\(…\)`, `\[…\]`. 백틱 코드 안은 수식이 아니다. 답이 흘러오는 중의 닫히지 않은 표지는 글자 그대로다.
// 금액의 `$`: 여는 `$` 뒤와 닫는 `$` 앞은 공백이 아니어야 하고, 닫는 `$` 뒤에 숫자가 오지 않아야 하며, `\text` 없이 한글이 든 것은 수식이 아니다.

export const MATH_LIMITS = {
  maxFormulaChars: 500,
  /** 답 하나의 수식 글자 합과 개수 */
  maxTotalChars: 3_000,
  maxFormulas: 100,
} as const;

/** tex가 null이면 글자 그대로 보인다. raw는 표지를 포함한 원문이다. */
export type MathSegment = { raw: string; tex: null } | { raw: string; tex: string; display: boolean };

/** 링크·그림·HTML 속성을 만드는 명령(KaTeX trust). trust를 꺼도 빨간 명령 이름이 남으므로 원문을 보인다. */
const TRUST_COMMANDS = /\\(?:href|url|includegraphics|html[A-Za-z]+)(?![A-Za-z])/;
const HANGUL = /[ㄱ-ㅎㅏ-ㅣ가-힣]/;
const BLANK = /\s/;

/** `$` 하나로 연 수식의 닫는 자리. 같은 줄의 다음 `$`가 닫는 조건을 못 갖추면 -1. */
function closingDollar(text: string, open: number): number {
  const first = text[open + 1];
  if (first === undefined || BLANK.test(first)) return -1;
  for (let i = open + 1; i < text.length && text[i] !== "\n"; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "$") {
      if (BLANK.test(text[i - 1]) || /[0-9]/.test(text[i + 1] ?? "")) return -1;
      const tex = text.slice(open + 1, i);
      return HANGUL.test(tex) && !tex.includes("\\text") ? -1 : i;
    }
  }
  return -1;
}

export function splitMath(text: string): MathSegment[] {
  const segments: MathSegment[] = [];
  let plain = 0; // 아직 내보내지 않은 글자의 시작
  let formulas = 0;
  let totalChars = 0;
  // 닫는 표지가 뒤에 없다고 한 번 알았으면 다시 찾지 않는다(열기만 많은 글이 제곱 시간이 되지 않게).
  const absent = new Set<string>();
  const find = (closer: string, from: number) => {
    if (absent.has(closer)) return -1;
    const at = text.indexOf(closer, from);
    if (at === -1) absent.add(closer);
    return at;
  };

  /** [start, end)가 수식 후보다. 상한과 금지 명령을 넘지 않으면 수식 조각으로 낸다. */
  const take = (start: number, end: number, width: number, display: boolean) => {
    const tex = text.slice(start + width, end - width);
    if (tex.trim() === "" || tex.length > MATH_LIMITS.maxFormulaChars || TRUST_COMMANDS.test(tex) || definesMacro(tex)) return;
    if (formulas >= MATH_LIMITS.maxFormulas || totalChars + tex.length > MATH_LIMITS.maxTotalChars) return;
    formulas += 1;
    totalChars += tex.length;
    if (start > plain) segments.push({ raw: text.slice(plain, start), tex: null });
    segments.push({ raw: text.slice(start, end), tex, display });
    plain = end;
  };

  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "`") {
      let width = 1;
      while (text[i + width] === "`") width++;
      const fence = "`".repeat(width);
      const close = find(fence, i + width);
      if (close !== -1) i = close + width;
      else i = width >= 3 ? text.length : i + width; // 닫히지 않은 코드 블록은 끝까지 코드다
    } else if (c === "\\") {
      const closer = text[i + 1] === "(" ? "\\)" : text[i + 1] === "[" ? "\\]" : null;
      const close = closer ? find(closer, i + 2) : -1;
      if (close === -1) i += 2;
      else {
        take(i, close + 2, 2, closer === "\\]");
        i = close + 2;
      }
    } else if (c === "$" && text[i + 1] === "$") {
      const close = find("$$", i + 2);
      if (close === -1) i += 2;
      else {
        take(i, close + 2, 2, true);
        i = close + 2;
      }
    } else if (c === "$") {
      const close = closingDollar(text, i);
      if (close === -1) i += 1;
      else {
        take(i, close + 1, 1, false);
        i = close + 1;
      }
    } else i += 1;
  }
  if (plain < text.length) segments.push({ raw: text.slice(plain), tex: null });
  return segments;
}
