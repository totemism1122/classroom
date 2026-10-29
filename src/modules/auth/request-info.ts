import { isIPv6 } from "node:net";
import { HttpError } from "@/lib/errors";

// 로그인 요청에서 읽는 값들. 순수 함수 위주라 Request 없이 시험할 수 있다.

export const UNKNOWN_IP = "unknown";

/** 로그인·remember 본문의 상한. Caddy는 /api/auth/*를 8KB로 막고, 앱은 4KB까지만 읽는다 (ADR 0012). */
export const AUTH_BODY_MAX_BYTES = 4096;

// IPv6 8그룹(16비트씩)으로 펼친다. isIPv6를 통과한 문자열만 받는다.
function expandIpv6(ip: string): number[] {
  let text = ip;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, -v4[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const fill = text.includes("::") ? Array<string>(8 - front.length - back.length).fill("0") : [];
  return [...front, ...fill, ...back].map((g) => parseInt(g, 16));
}

/**
 * rate limit용 IP 키 값. IPv4-mapped IPv6(::ffff:1.2.3.4)는 IPv4로, 그 밖의 IPv6는 /64 접두사로 묶는다
 * (한 가정·학교가 /64를 통째로 받으므로 주소를 바꿔 가며 한도를 피할 수 없게 한다). 압축 표기와 대소문자는 정규화한다.
 * IP 모양이 아니면 소문자로 바꾼 그대로 쓴다.
 */
export function normalizeIp(raw: string): string {
  const ip = raw.replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  if (!isIPv6(ip)) return ip;
  const g = expandIpv6(ip);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/**
 * X-Forwarded-For의 맨 오른쪽 값 (ADR 0012). Caddy가 붙이는 값이고 app 포트는 외부에 열지 않는다.
 * 왼쪽 값은 클라이언트가 마음대로 쓸 수 있어 믿지 않는다. 없으면 하나의 키 "unknown"으로 묶는다.
 */
export function clientIp(forwardedFor: string | null): string {
  const parts = (forwardedFor ?? "").split(",").map((p) => p.trim());
  const last = parts.findLast((p) => p !== "");
  return last === undefined ? UNKNOWN_IP : normalizeIp(last);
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

/**
 * 쿠키를 쓰는 상태 변경 요청(로그인·로그아웃)의 CSRF 이중 방어 (ADR 0012 보강).
 * Origin이 있으면 요청 Host와 같아야 하고, Sec-Fetch-Site가 cross-site면 거부한다. 둘 다 403.
 */
export function assertSameSiteRequest(req: Request): void {
  const host = req.headers.get("host") ?? new URL(req.url).host;
  if (!isSameOrigin(req.headers.get("origin"), host) || req.headers.get("sec-fetch-site") === "cross-site") {
    throw new HttpError(403, "허용되지 않은 요청입니다.");
  }
}

/** Content-Type이 application/json인가 (charset 같은 파라미터는 허용) */
export function isJsonContentType(contentType: string | null): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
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
