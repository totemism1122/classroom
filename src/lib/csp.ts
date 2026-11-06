// Content-Security-Policy 정책 문자열의 유일한 출처(ADR 0019). 헤더는 src/proxy.ts가 요청마다 이 함수로 만들어 붙이고, Caddy는 CSP를 내보내지 않는다.
// 허용 출처를 바꾸는 일은 ADR 0019를 먼저 고친다.

/** frame-src 허용 목록(ADR 0018 4절): 유튜브(nocookie)·Vimeo 임베드와 구글 문서 미리보기. 이 세 호스트만 iframe으로 띄운다. */
export const FRAME_SRC_HOSTS = ["https://www.youtube-nocookie.com", "https://player.vimeo.com", "https://docs.google.com"] as const;

/** 요청마다 새 nonce. 16바이트 CSPRNG → base64(CSP nonce 문법). */
export function createNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
}

export type CspOptions = {
  nonce: string;
  /** 개발 서버(next dev)만 true. React 개발 모드가 eval로 호출 스택을 복원하므로 'unsafe-eval'을 더한다. 운영 빌드에는 넣지 않는다. */
  dev: boolean;
};

export function buildCsp({ nonce, dev }: CspOptions): string {
  const directives: [string, string[]][] = [
    ["default-src", ["'self'"]],
    // 'strict-dynamic': nonce가 붙은 스크립트가 만든 스크립트(Next 청크)를 허용한다. 이 키워드가 있으면 브라우저는 호스트·'self' 항목을 무시한다.
    ["script-src", ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(dev ? ["'unsafe-eval'"] : [])]],
    // 'unsafe-inline': KaTeX가 수식 요소에 인라인 style을 쓴다. 스크립트가 아니라 스타일만 열어 둔다.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    // data:는 두지 않는다(ADR 0019). 앱 화면에 data: 이미지가 없고(QR은 인라인 SVG), 마크다운의 data: 이미지는 정화 단계에서 지운다.
    // 영상 썸네일 두 호스트(#83): 재생 때 이 두 호스트의 이미지가 이 문서의 img-src에 막혔다는 위반 보고가 났다(위반 보고 기준, 원인은 추정, ADR 0019). 마크다운의 외부 이미지는 이 허용과 상관없이 정화 단계가 지운다.
    ["img-src", ["'self'", "blob:", "https://i.ytimg.com", "https://i.vimeocdn.com"]],
    ["font-src", ["'self'"]], // data:는 두지 않는다(ADR 0019). KaTeX·Pretendard CSS의 글꼴은 모두 파일 주소(url(fonts/…))다
    ["connect-src", ["'self'"]],
    // PDF.js 워커: 번들러가 /_next/static/media로 내보내는 같은 출처 파일이다(blob: 워커는 쓰지 않는다, ADR 0019).
    ["worker-src", ["'self'"]],
    ["frame-src", [...FRAME_SRC_HOSTS]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    // PDF.js는 iframe 없이 컴포넌트로 띄우므로 'none' 유지(같은 출처 iframe으로 바꾸게 되면 'self').
    ["frame-ancestors", ["'none'"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

/**
 * `/api/` 요청에 붙이는 고정 정책(nonce 없음). API는 JSON·파일을 주지만, 없는 경로의 404는 앱의 not-found HTML 페이지가 나간다.
 * 그 응답에도 CSP가 정확히 하나 있어야 하므로 아무것도 실행·로드하지 못하게 막는다(사람이 볼 화면이 아니다).
 */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/**
 * 응답에 API_CSP를 붙인다. proxy를 거치지 않는 /api 경로(업로드, src/proxy.ts의 matcher 참조)의 라우트가 쓴다.
 * 이미 CSP를 정한 응답(파일 응답의 sandbox 정책)은 덮어쓰지 않아 CSP는 언제나 하나다.
 */
export function withApiCsp(response: Response): Response {
  if (!response.headers.has("content-security-policy")) response.headers.set("content-security-policy", API_CSP);
  return response;
}
