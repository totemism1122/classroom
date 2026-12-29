import { API_CSP } from "@/lib/csp";

// 모든 API 오류 응답은 {error:{code,message}} (ARCHITECTURE 5절).

export type HttpStatus = 400 | 401 | 403 | 404 | 408 | 409 | 413 | 415 | 423 | 429 | 503;

const DEFAULT_CODES: Record<HttpStatus, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  408: "request_timeout",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  423: "locked",
  429: "rate_limited",
  503: "unavailable",
};

export class HttpError extends Error {
  constructor(
    readonly status: HttpStatus,
    message: string,
    readonly code: string = DEFAULT_CODES[status],
    /** 응답에 덧붙일 헤더 (예: Retry-After) */
    readonly headers?: Record<string, string>,
    /** 응답 본문에 `error`와 나란히 덧붙일 필드 (예: 400의 issues) */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

// CSP는 proxy가 /api 응답에 붙이지만, proxy를 거치지 않는 경로(업로드)의 오류 응답에도 같은 정책이 나가도록 여기서도 붙인다(같은 값이라 하나로 합쳐진다).
export function errorResponse(status: number, code: string, message: string, headers?: Record<string, string>, extra?: Record<string, unknown>): Response {
  return Response.json({ error: { code, message }, ...extra }, { status, headers: { "Cache-Control": "no-store", "Content-Security-Policy": API_CSP, ...headers } });
}

export function toErrorResponse(error: unknown): Response {
  if (error instanceof HttpError) return errorResponse(error.status, error.code, error.message, error.headers, error.extra);
  // 내부 메시지에는 쿼리·값이 섞일 수 있으므로 서버 로그에만 남기고 응답에는 싣지 않는다.
  console.error(error);
  return errorResponse(500, "internal", "서버 오류가 발생했습니다.");
}

/**
 * 라우트 핸들러 래퍼: throw된 오류(주로 가드의 HttpError)를 {error:{code,message}} 응답으로 바꾼다.
 * 절대 규칙 1에 따라 콜백의 첫 문장은 `await requireStudent(...)` 또는 `await requireTeacher(...)`여야 한다
 * (tests/unit/api-guards-static.test.ts가 검사한다).
 */
export function apiRoute<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}
