// 브라우저에서 /api를 부르는 얇은 도구. 쿠키는 브라우저가 알아서 싣고 받는다(같은 출처).
// 인증 POST는 Content-Type: application/json이 필수다(서버가 415로 거부한다).

export type ApiSuccess<T> = {
  ok: true;
  status: number;
  data: T;
  /** 응답의 Date 헤더(서버 시각). 헤더가 없으면 필드가 없다. 서버 시각을 보여 주는 화면(워터마크)이 쓴다. */
  serverDate?: string;
};
export type ApiFailure = {
  ok: false;
  /** 0이면 응답을 받지 못한 것(네트워크 오류) */
  status: number;
  code: string | null;
  message: string | null;
  /** Retry-After 헤더(초) */
  retryAfter: number | null;
  /** 오류 본문에 `error`와 나란히 온 필드(409 version_conflict의 current, 400 required_missing의 missing 등). 없으면 필드가 없다. */
  extra?: Record<string, unknown>;
};
export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

async function send<T>(method: Method, path: string, init: { body?: BodyInit; contentType?: string; headers?: Record<string, string>; signal?: AbortSignal; keepalive?: boolean }): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: init.contentType || init.headers ? { ...(init.contentType ? { "content-type": init.contentType } : {}), ...init.headers } : undefined,
      body: init.body,
      cache: "no-store",
      signal: init.signal,
      ...(init.keepalive ? { keepalive: true } : {}),
    });
  } catch {
    return { ok: false, status: 0, code: "network", message: null, retryAfter: null };
  }
  const text = await res.text().catch(() => "");
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.ok) {
    const serverDate = res.headers.get("date");
    return { ok: true, status: res.status, data: json as T, ...(serverDate ? { serverDate } : {}) };
  }

  const error = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const retry = Number(res.headers.get("Retry-After"));
  const rest = Object.fromEntries(Object.entries(json !== null && typeof json === "object" && !Array.isArray(json) ? json : {}).filter(([name]) => name !== "error"));
  return {
    ok: false,
    status: res.status,
    code: typeof error?.code === "string" ? error.code : null,
    message: typeof error?.message === "string" ? error.message : null,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
    ...(Object.keys(rest).length > 0 ? { extra: rest } : {}),
  };
}

/** 요청 헤더(If-Match·X-Student-Id 등. content-type은 JSON·본문 종류가 정한다)와 중단 신호. */
export type RequestOptions = { headers?: Record<string, string>; signal?: AbortSignal };

/** signal을 주면 abort 때 요청을 끊는다(끊긴 요청은 network 실패로 돌아온다). */
export function postJson<T = unknown>(path: string, body: unknown = {}, options?: AbortSignal | RequestOptions): Promise<ApiResult<T>> {
  const extra = options instanceof AbortSignal ? { signal: options } : (options ?? {});
  return send<T>("POST", path, { body: JSON.stringify(body), contentType: "application/json", ...extra });
}

/**
 * 응답을 기다리지 않고 버리는 JSON POST(열람 기록). `keepalive`라 페이지를 떠나는 도중에도 요청이 끝까지 간다(ADR 0018 이력 #54).
 * navigator.sendBeacon이 아니라 fetch인 이유: 헤더(Content-Type: application/json)를 정해 서버의 Origin·JSON 검사를 그대로 지킨다.
 * 실패(네트워크·429)는 버린다.
 */
export function postJsonKeepalive(path: string, body: unknown): void {
  void send("POST", path, { body: JSON.stringify(body), contentType: "application/json", keepalive: true });
}

export function patchJson<T = unknown>(path: string, body: unknown, options: RequestOptions = {}): Promise<ApiResult<T>> {
  return send<T>("PATCH", path, { body: JSON.stringify(body), contentType: "application/json", ...options });
}

export function putJson<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
  return send<T>("PUT", path, { body: JSON.stringify(body), contentType: "application/json" });
}

export function getJson<T = unknown>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  return send<T>("GET", path, { ...options });
}

/** 본문이 없는 POST(예: 잠금 해제). 서버가 같은 사이트 요청인지 Origin으로 확인한다. */
export function postEmpty<T = unknown>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  return send<T>("POST", path, { ...options });
}

/** 파일 바이트를 그대로 보내는 POST(명단 xlsx, 자료 첨부). 고른 File을 그대로 넘기면 메모리에 따로 복사하지 않는다. */
export function postBytes<T = unknown>(path: string, bytes: ArrayBuffer | Blob, contentType: string): Promise<ApiResult<T>> {
  return send<T>("POST", path, { body: bytes, contentType });
}

/** 본문이 없는 DELETE(응답 204 또는 `{ ok: true }`). 서버가 같은 사이트 요청인지 Origin으로 확인한다. */
export function deleteRequest<T = null>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  return send<T>("DELETE", path, { ...options });
}
