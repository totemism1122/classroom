import { splitMath } from "@/lib/math-segments";

// 문항 본문(마크다운)의 앞부분을 한 줄 글로 줄이는 순수 함수. 교사 화면의 문항 목록과 학생 표의 문항 요약(sheets/problem-cells)이 같은 규칙을 쓴다.

const EXCERPT_CHARS = 80;
/** 정규식을 돌리기 전에 앞부분만 쓴다(20,000자 본문 수십 개에 정규식을 매번 돌리지 않는다) */
const EXCERPT_SOURCE_CHARS = 1_000;

/** `maxChars`자에서 자르고 "…"를 붙인다. 자를 자리가 수식 안이면 그 수식 끝까지 넣는다(반쯤 남은 수식은 그릴 수 없다, 이슈 326). */
export function clipText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  let cut = chars.slice(0, maxChars).join("").length;
  let start = 0;
  for (const segment of splitMath(text)) {
    const end = start + segment.raw.length;
    if (segment.tex !== null && start < cut && cut < end) cut = end;
    start = end;
  }
  return cut < text.length ? `${text.slice(0, cut)}…` : text;
}

/** 본문 앞부분을 한 줄 글로: 그림 문법은 "[그림]"으로, 줄바꿈·연속 공백은 공백 하나로 줄인다. 화면은 글자와 수식만 그린다(HTML이 아니다). */
export function excerptOf(bodyMd: string, maxChars = EXCERPT_CHARS): string {
  return clipText(bodyMd.slice(0, EXCERPT_SOURCE_CHARS).replace(/!\[[^\]]*\]\([^)]*\)/g, "[그림]").replace(/\s+/g, " ").trim(), maxChars);
}
