import { readLimitedText } from "@/lib/body";
import { HttpError } from "@/lib/errors";
import { isJsonContentType } from "./request-info";

// TODO(#16 병합 후 readAuthJson): PR #16이 src/modules/auth/auth-request.ts로 공통화하는 중이다. 병합되면 이 파일을 그쪽으로 합친다.
/** 인증 요청 본문은 짧은 JSON 객체 한 개다. Caddy는 /api/auth/*를 8KB로 막고, 앱은 4KB까지만 읽는다. */
export const AUTH_BODY_MAX_BYTES = 4096;

/**
 * JSON 객체 본문을 읽는다. Content-Type이 JSON이 아니면 415, 한도를 넘으면 413.
 * 파싱할 수 없거나 객체가 아니면 null (호출한 쪽이 400으로 응답한다).
 */
export async function readJsonObject(req: Request, maxBytes: number = AUTH_BODY_MAX_BYTES): Promise<Record<string, unknown> | null> {
  if (!isJsonContentType(req.headers.get("content-type"))) {
    throw new HttpError(415, "JSON 요청만 받을 수 있습니다.", "unsupported_media_type");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readLimitedText(req, maxBytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return null;
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}
