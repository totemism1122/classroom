import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { DID_COOKIE, didCookie, generateDid, isValidDid } from "@/modules/auth/device";
import { clientIp, isSameOrigin, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";
import { loginStudent } from "@/modules/auth/student-login";

// 세션이 생기기 전 단계라 가드 대신 rate limit을 건다(ADR 0010, 0012).
export const POST = apiRoute(async (req: Request) => {
  const host = req.headers.get("host") ?? new URL(req.url).host;
  if (!isSameOrigin(req.headers.get("origin"), host)) throw new HttpError(403, "허용되지 않은 요청입니다.");

  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
  if (typeof body?.code !== "string") throw new HttpError(400, "코드를 입력해 주세요.", "invalid_request");

  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const rawDid = cookies.get(DID_COOKIE)?.value;
  const did = isValidDid(rawDid) ? rawDid : undefined;

  const result = await loginStudent({
    code: body.code,
    did,
    ip: clientIp(req.headers.get("x-forwarded-for")),
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    previousSessionToken: sessionTokenFrom(cookies),
    at: now(),
  });

  let res: Response;
  if (result.kind === "ok") {
    res = Response.json({ courseId: result.courseId }, { headers: { "Cache-Control": "no-store" } });
    res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
  } else if (result.kind === "locked") {
    res = errorResponse(429, "too_many_attempts", "시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.", {
      "Retry-After": String(result.retryAfterSeconds),
    });
  } else {
    res = errorResponse(401, "invalid_code", "코드를 다시 확인해 주세요.");
  }
  // 기기 키는 없으면 새로 준다. 다음 시도부터 이 기기의 실패가 따로 세어진다.
  res.headers.append("Set-Cookie", didCookie(did ?? generateDid()));
  return res;
});
