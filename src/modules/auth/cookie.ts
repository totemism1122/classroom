// 인증 쿠키(세션·did·remember·교사 기기)가 공유하는 속성. __Host- 접두 규칙에 맞게 Secure·Path=/·Domain 없음이다.
// Secure를 끄는 옵션은 두지 않는다. 개발도 localhost(브라우저가 Secure 쿠키를 허용)나 HTTPS로 한다.
const ATTRS = ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"];

export function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  return [`${name}=${value}`, `Max-Age=${maxAgeSeconds}`, ...ATTRS].join("; ");
}

/** 같은 이름을 즉시 만료시키는 삭제 쿠키 */
export function clearedCookieHeader(name: string): string {
  return cookieHeader(name, "", 0);
}
