import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now, seoulEpochDay } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { DID_COOKIE, didCookie, nextDidCookie, parseDeviceCookie } from "@/modules/auth/device";
import { LOCK_MS } from "@/modules/auth/rate-limit";
import { clientIp, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { REMEMBER_COOKIE, clearedRememberCookie, rememberCookieHeader } from "@/modules/auth/remember";
import { sessionCookie } from "@/modules/auth/session";
import { loginStudent } from "@/modules/auth/student-login";

/** 틀린 원인(없는 코드·형식·비활성)은 구분하지 않고, 이 기기에 남은 횟수만 덧붙인다(ADR 0012, 이슈 287). */
function invalidCodeMessage(remaining: number | undefined): string {
  const base = "코드를 다시 확인해 주세요.";
  if (remaining === undefined) return base;
  const minutes = LOCK_MS / 60_000;
  return remaining === 0 ? `${base} 이제 이 기기에서 ${minutes}분 동안 로그인할 수 없습니다.` : `${base} 이 기기에서 ${remaining}번 더 틀리면 ${minutes}분 동안 로그인할 수 없습니다.`;
}

// 세션이 생기기 전 단계라 가드 대신 rate limit을 건다(ADR 0010, 0012).
export const POST = apiRoute(async (req: Request) => {
  const body = await readAuthJson(req);
  if (typeof body.code !== "string") throw new HttpError(400, "코드를 입력해 주세요.", "invalid_request");
  if (body.remember !== undefined && typeof body.remember !== "boolean") {
    throw new HttpError(400, "요청 형식이 올바르지 않습니다.", "invalid_request");
  }

  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const at = now();
  const today = seoulEpochDay(at);
  const previousRememberCookie = cookies.get(REMEMBER_COOKIE)?.value;
  const device = parseDeviceCookie(cookies.get(DID_COOKIE)?.value, today);

  const result = await loginStudent({
    code: body.code,
    did: device?.did,
    trusted: device?.trusted ?? false,
    ip: clientIp(req.headers.get("x-forwarded-for")),
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    remember: body.remember === true,
    previousRememberCookie,
    previousSessionToken: sessionTokenFrom(cookies),
    at,
  });

  let res: Response;
  if (result.kind === "ok") {
    // remember는 실제로 발급했는지다. 강좌가 OFF면 false이고 로그인만 성공한다.
    res = Response.json({ courseId: result.courseId, remember: result.remember !== null }, { headers: { "Cache-Control": "no-store" } });
    res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
    // 새로 발급하지 않았는데 이 기기에 remember 쿠키가 있었다면 지운다(서버 쪽 토큰은 로그인 트랜잭션에서 이미 폐기했다).
    if (result.remember) res.headers.append("Set-Cookie", rememberCookieHeader(result.remember));
    else if (previousRememberCookie !== undefined) res.headers.append("Set-Cookie", clearedRememberCookie());
  } else if (result.kind === "locked") {
    res = errorResponse(429, "too_many_attempts", "시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.", {
      "Retry-After": String(result.retryAfterSeconds),
    });
  } else {
    res = errorResponse(401, "invalid_code", invalidCodeMessage(result.remaining));
  }
  // 기기 키는 없으면 새로 준다. 로그인에 성공한 기기는 (발급 한도 안에서) 신뢰 기기가 된다.
  res.headers.append("Set-Cookie", didCookie(nextDidCookie(device, result, today)));
  return res;
});
