// 서버가 렌더하고 정화한 HTML(문항·자료 마크다운)을 보여 주는 유일한 자리(ADR 0018 7절). 이 프로젝트에서 dangerouslySetInnerHTML은 여기에만 둔다
// (tests/unit/inner-html-static.test.ts가 강제한다).
// html은 반드시 src/modules/problems/render.ts(renderMarkdown)의 결과여야 한다: 클라이언트에는 마크다운 파서·정화기가 없고, 그 밖의 문자열을 넣으면 정화가 빠진다.
// KaTeX 스타일은 이 컴포넌트가 가져온다(수식을 그리는 모든 화면에 따라온다). 글꼴은 CSS의 파일 주소(url(fonts/KaTeX_….woff2))라 빌드가 .next/static/media로 내보내고,
// CSP font-src 'self'로 충분하다(ADR 0019, E2E가 확인한다). 본문 모양(.rendered-md)은 globals.css의 토큰 기반 규칙이다.
import "katex/dist/katex.min.css";

type Props = {
  /** renderMarkdown이 만든 정화된 HTML */
  html: string;
  className?: string;
  "data-testid"?: string;
};

export function RenderedHtml({ html, className, "data-testid": testId }: Props) {
  return <div className={className ? `rendered-md ${className}` : "rendered-md"} data-testid={testId} dangerouslySetInnerHTML={{ __html: html }} />;
}
