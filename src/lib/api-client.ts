// 브라우저에서 /api를 부르는 얇은 도구. 쿠키는 브라우저가 알아서 싣고 받는다(같은 출처).
// 인증 POST는 Content-Type: application/json이 필수다(서버가 415로 거부한다).

export type ApiSuccess<T> = { ok: true; status: number; data: T };
export type ApiFailure = {
  ok: false;
  /** 0이면 응답을 받지 못한 것(네트워크 오류) */
  status: number;
  code: string | null;
  message: string | null;
  /** Retry-After 헤더(초) */
  retryAfter: number | null;
};
export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

async function send<T>(method: Method, path: string, init: { body?: BodyInit; contentType?: string; signal?: AbortSignal }): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: init.contentType ? { "content-type": init.contentType } : undefined,
      body: init.body,
      cache: "no-store",
      signal: init.signal,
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
  if (res.ok) return { ok: true, status: res.status, data: json as T };

  const error = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const retry = Number(res.headers.get("Retry-After"));
  return {
    ok: false,
    status: res.status,
    code: typeof error?.code === "string" ? error.code : null,
    message: typeof error?.message === "string" ? error.message : null,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
  };
}

/** signal을 주면 abort 때 요청을 끊는다(끊긴 요청은 network 실패로 돌아온다). */
export function postJson<T = unknown>(path: string, body: unknown = {}, signal?: AbortSignal): Promise<ApiResult<T>> {
  return send<T>("POST", path, { body: JSON.stringify(body), contentType: "application/json", signal });
}

export function patchJson<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
  return send<T>("PATCH", path, { body: JSON.stringify(body), contentType: "application/json" });
}

export function putJson<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
  return send<T>("PUT", path, { body: JSON.stringify(body), contentType: "application/json" });
}

export function getJson<T = unknown>(path: string): Promise<ApiResult<T>> {
  return send<T>("GET", path, {});
}

/** 본문이 없는 POST(예: 잠금 해제). 서버가 같은 사이트 요청인지 Origin으로 확인한다. */
export function postEmpty<T = unknown>(path: string): Promise<ApiResult<T>> {
  return send<T>("POST", path, {});
}

/** 파일 바이트를 그대로 보내는 POST(명단 xlsx, 자료 첨부). 고른 File을 그대로 넘기면 메모리에 따로 복사하지 않는다. */
export function postBytes<T = unknown>(path: string, bytes: ArrayBuffer | Blob, contentType: string): Promise<ApiResult<T>> {
  return send<T>("POST", path, { body: bytes, contentType });
}

/** 본문이 없는 DELETE(응답 204 또는 `{ ok: true }`). 서버가 같은 사이트 요청인지 Origin으로 확인한다. */
export function deleteRequest<T = null>(path: string): Promise<ApiResult<T>> {
  return send<T>("DELETE", path, {});
}
