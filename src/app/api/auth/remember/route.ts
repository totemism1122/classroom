import { apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { REMEMBER_COOKIE, clearedRememberCookie, loginWithRemember, rememberCookieHeader } from "@/modules/auth/remember";
import { summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";

// 세션이 없는 화면(학생 로그인 화면)이 부른다. 세션이 생기기 전 단계라 가드 대신 토큰 검증이 관문이다(ADR 0010, 0013).
// 본문은 필요 없다(비어 있거나 {}). 그래도 Content-Type: application/json을 요구한다: 다른 사이트의 form/text 요청이
// 브라우저 사전 요청(preflight) 없이 들어오지 못하게 하는 로그인과 같은 규칙이고, 정상 호출자는 헤더 하나만 붙이면 된다.
export const POST = apiRoute(async (req: Request) => {
  await readAuthJson(req, { allowEmpty: true }); // 본문은 쓰지 않는다. 검사만 한다.

  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const result = await loginWithRemember({
    cookie: cookies.get(REMEMBER_COOKIE)?.value,
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    previousSessionToken: sessionTokenFrom(cookies),
    at: now(),
  });

  if (result.kind === "rejected") {
    // 거부 사유(도난·만료·불일치 …)는 응답에 싣지 않는다. 쿠키는 지운다. 단 회전 직후 30초 안의 불일치(concurrent)는
    // 같은 기기의 다른 요청이 새 쿠키를 이미 줬을 수 있으므로 지우지 않는다(늦게 도착한 응답이 최신 쿠키를 지우지 않게, ADR 0013).
    const res = errorResponse(401, "invalid_remember", "다시 로그인해 주세요.");
    if (result.reason !== "concurrent") res.headers.append("Set-Cookie", clearedRememberCookie());
    return res;
  }

  const res = Response.json({ courseId: result.courseId }, { headers: { "Cache-Control": "no-store" } });
  res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
  if (result.rotated) res.headers.append("Set-Cookie", rememberCookieHeader(result.rotated));
  return res;
});
