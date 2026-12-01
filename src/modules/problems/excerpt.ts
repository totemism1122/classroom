// 문항 본문(마크다운)의 앞부분을 한 줄 글로 줄이는 순수 함수. 교사 화면의 문항 목록과 학생 표의 문항 요약(sheets/problem-cells)이 같은 규칙을 쓴다.

const EXCERPT_CHARS = 80;
/** 정규식을 돌리기 전에 앞부분만 쓴다(20,000자 본문 수십 개에 정규식을 매번 돌리지 않는다) */
const EXCERPT_SOURCE_CHARS = 1_000;

/** 본문 앞부분을 한 줄 글로: 그림 문법은 "[그림]"으로, 줄바꿈·연속 공백은 공백 하나로 줄인다. 화면은 글자로만 보여 준다(HTML이 아니다). */
export function excerptOf(bodyMd: string, maxChars = EXCERPT_CHARS): string {
  const text = bodyMd.slice(0, EXCERPT_SOURCE_CHARS).replace(/!\[[^\]]*\]\([^)]*\)/g, "[그림]").replace(/\s+/g, " ").trim();
  const chars = [...text];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text;
}
