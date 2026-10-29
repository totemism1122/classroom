// 로그인 요청에서 읽는 값들. 순수 함수라 Request 없이 시험할 수 있다.

export const UNKNOWN_IP = "unknown";

/**
 * X-Forwarded-For의 맨 오른쪽 값 (ADR 0012). Caddy가 붙이는 값이고 app 포트는 외부에 열지 않는다.
 * 왼쪽 값은 클라이언트가 마음대로 쓸 수 있어 믿지 않는다. 없으면 하나의 키 "unknown"으로 묶는다.
 */
export function clientIp(forwardedFor: string | null): string {
  const parts = (forwardedFor ?? "").split(",").map((p) => p.trim());
  return parts.findLast((p) => p !== "") ?? UNKNOWN_IP;
}

/** Origin 헤더가 있으면 요청 Host와 같은 사이트여야 한다. 없으면 통과(같은 출처 요청·비브라우저). */
export function isSameOrigin(origin: string | null, host: string): boolean {
  if (origin === null) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const OS_PATTERNS: [string, RegExp][] = [
  ["iPad", /iPad/],
  ["iPhone", /iPhone/],
  ["ChromeOS", /CrOS/],
  ["Android", /Android/],
  ["Windows", /Windows NT/],
  ["Mac", /Macintosh/],
];

// 순서가 의미를 가진다: Edge·Opera·iOS 크롬은 UA에 Chrome/Safari도 함께 들어 있다.
const BROWSER_PATTERNS: [string, RegExp][] = [
  ["Edge", /Edg(?:e|A|iOS)?\//],
  ["Opera", /OPR\//],
  ["Firefox", /Firefox\/|FxiOS\//],
  ["Chrome", /Chrome\/|CriOS\//],
  ["Safari", /Safari\//],
];

/** 감사 기록용 짧은 기기 요약: "iPad Safari", "ChromeOS Chrome", 모르면 "Other". UA 원문은 남기지 않는다. */
export function summarizeUserAgent(ua: string | null): string {
  if (!ua) return "Other";
  const os = OS_PATTERNS.find(([, re]) => re.test(ua))?.[0];
  const browser = BROWSER_PATTERNS.find(([, re]) => re.test(ua))?.[0];
  return os && browser ? `${os} ${browser}` : "Other";
}
