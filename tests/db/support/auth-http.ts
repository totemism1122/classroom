import { DID_COOKIE } from "@/modules/auth/device";
import { REMEMBER_COOKIE } from "@/modules/auth/remember";
import { SESSION_COOKIE } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE } from "@/modules/auth/teacher-device";

// 인증 라우트 시험이 함께 쓰는 HTTP 도구: 요청 빌더, Set-Cookie 파서, 응답 읽기, 관리자 라우트 호출기.

export const SITE = "https://school.test";
export const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

export type RequestOptions = {
  body?: unknown;
  /** 본문을 그대로 보낸다(깨진 JSON·초과 크기 등). body보다 우선한다. */
  raw?: string;
  /** 세션 쿠키 값 */
  session?: string;
  /** 학생 remember 쿠키 값 */
  remember?: string;
  /** 학생 기기 쿠키 값 (신뢰 did는 서명된 값 그대로) */
  did?: string;
  /** 교사 신뢰 표시 쿠키 값 (__Host-classroom_tdev) */
  device?: string;
  ip?: string;
  ua?: string;
  /** null이면 Origin 헤더를 보내지 않는다 */
  origin?: string | null;
  /** null이면 Content-Type 헤더를 보내지 않는다 */
  contentType?: string | null;
  secFetchSite?: string;
  headers?: Record<string, string>;
};

/** 요청 헤더. 기본은 같은 사이트 Origin + JSON + iPad UA. */
export function authHeaders(opts: RequestOptions = {}): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": opts.ua ?? IPAD_UA, ...opts.headers };
  if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
  if (opts.secFetchSite) headers["sec-fetch-site"] = opts.secFetchSite;
  const cookies = [
    opts.session && `${SESSION_COOKIE}=${opts.session}`,
    opts.remember && `${REMEMBER_COOKIE}=${opts.remember}`,
    opts.did && `${DID_COOKIE}=${opts.did}`,
    opts.device && `${TEACHER_DEVICE_COOKIE}=${opts.device}`,
  ].filter(Boolean);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (opts.ip !== undefined) headers["x-forwarded-for"] = opts.ip;
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  return headers;
}

/** 인증 라우트로 가는 POST 요청 */
export function jsonRequest(path: string, opts: RequestOptions = {}): Request {
  return new Request(`${SITE}${path}`, { method: "POST", headers: authHeaders(opts), body: opts.raw ?? JSON.stringify(opts.body ?? {}) });
}

export const setCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
/** Set-Cookie 한 줄의 값 부분(속성 제외) */
export const cookieValue = (line: string | undefined) => line?.split(";")[0].split("=").slice(1).join("=");
export const cookieOf = (res: Response, name: string) => cookieValue(setCookie(res, name));
export const sessionOf = (res: Response) => cookieOf(res, SESSION_COOKIE);
export const rememberOf = (res: Response) => cookieOf(res, REMEMBER_COOKIE);
export const deviceOf = (res: Response) => cookieOf(res, TEACHER_DEVICE_COOKIE);
export const didOf = (res: Response) => cookieOf(res, DID_COOKIE);

export const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
export const errorCode = async (res: Response) => (await json<{ error: { code: string } }>(res)).error.code;

export type RouteHandler = (req: Request, ctx: never) => Promise<Response>;
export type RouteCall = {
  /** 세션 토큰. 없으면 무세션 */
  as?: string;
  body?: unknown;
  /** 본문을 그대로 보낸다(xlsx·깨진 JSON) */
  raw?: BodyInit;
  type?: string | null;
  params?: Record<string, string>;
  query?: string;
  origin?: string;
  ip?: string;
  /** 추가 헤더 */
  headers?: Record<string, string>;
  /** 본문도 Content-Type도 없는 POST. 브라우저의 postEmpty(src/lib/api-client.ts)와 같다(잠금 해제 등). */
  empty?: boolean;
};

/**
 * 관리자 라우트 핸들러를 직접 부르는 함수를 만든다. 가드는 next/headers 대신 시험 파일이 대체한 readSessionToken으로 세션을 읽으므로,
 * 시험 파일이 그 변수를 쓰는 setToken을 넘긴다(vi.mock은 시험 파일에서만 걸 수 있다).
 */
export function routeCaller(setToken: (token: string | undefined) => void) {
  return async function call(handler: RouteHandler, method: string, path: string, opts: RouteCall = {}): Promise<Response> {
    setToken(opts.as);
    const hasBody = method !== "GET" && method !== "DELETE" && !opts.empty;
    const headers = authHeaders({
      session: opts.as,
      origin: opts.origin,
      ip: opts.ip,
      headers: opts.headers,
      contentType: hasBody ? (opts.type === undefined ? "application/json" : opts.type) : null,
    });
    const body = hasBody ? (opts.raw ?? JSON.stringify(opts.body ?? {})) : undefined;
    const req = new Request(`${SITE}${path}${opts.query ?? ""}`, { method, headers, body });
    return handler(req, { params: Promise.resolve(opts.params ?? {}) } as never);
  };
}
