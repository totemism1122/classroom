import { readLimitedText } from "@/lib/body";
import { HttpError } from "@/lib/errors";
import { AUTH_BODY_MAX_BYTES, assertSameSiteRequest, isJsonContentType } from "./request-info";

/**
 * 쿠키를 쓰는 인증 POST(학생 로그인, remember, 교사 로그인 …)의 공통 전처리 (ADR 0012).
 * 순서: 같은 출처 검사(403) → Content-Type application/json(415) → 본문 4KB 읽기(413) → JSON 객체 파싱(400).
 * 본문이 없는 요청(remember)은 allowEmpty로 빈 본문을 {}로 받는다. 기본 한도 4KB보다 큰 본문(명단 붙여넣기 등)은 maxBytes로 늘린다. 로그아웃은 본문을 읽지 않으므로 assertSameSiteRequest만 쓴다.
 * 실패는 모두 HttpError라 apiRoute가 응답으로 바꾼다. 필드 검증은 호출한 라우트의 몫이다.
 */
export async function readAuthJson(req: Request, options: { allowEmpty?: boolean; maxBytes?: number } = {}): Promise<Record<string, unknown>> {
  assertSameSiteRequest(req);
  if (!isJsonContentType(req.headers.get("content-type"))) {
    throw new HttpError(415, "JSON 요청만 받을 수 있습니다.", "unsupported_media_type");
  }
  const text = (await readLimitedText(req, options.maxBytes ?? AUTH_BODY_MAX_BYTES)).trim();
  if (text === "" && options.allowEmpty) return {};

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "요청 형식이 올바르지 않습니다.", "invalid_request");
  }
  return body as Record<string, unknown>;
}
