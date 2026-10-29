import { apiRoute } from "@/lib/errors";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { REMEMBER_COOKIE, clearedRememberCookie, revokeRememberByCookie } from "@/modules/auth/remember";
import { clearedSessionCookie, revokeSession } from "@/modules/auth/session";

// 세션이 없어도 쿠키만 지우고 204를 돌려준다(ADR 0010). 다른 사이트가 사용자를 로그아웃시키지 못하도록 Origin·Sec-Fetch-Site를 본다.
// 이 기기의 remember 토큰도 폐기한다(ADR 0013). 다른 기기의 토큰은 건드리지 않는다.
export const POST = apiRoute(async (req: Request) => {
  assertSameSiteRequest(req);
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const token = sessionTokenFrom(cookies);
  if (token) await revokeSession(token);
  await revokeRememberByCookie(cookies.get(REMEMBER_COOKIE)?.value);
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", clearedSessionCookie());
  headers.append("Set-Cookie", clearedRememberCookie());
  return new Response(null, { status: 204, headers });
});
