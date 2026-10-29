import { apiRoute } from "@/lib/errors";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { clearedSessionCookie, revokeSession } from "@/modules/auth/session";

// 세션이 없어도 쿠키만 지우고 204를 돌려준다(ADR 0010). 다른 사이트가 사용자를 로그아웃시키지 못하도록 Origin·Sec-Fetch-Site를 본다.
export const POST = apiRoute(async (req: Request) => {
  assertSameSiteRequest(req);
  const token = sessionTokenFrom(parseCookieHeader(req.headers.get("cookie")));
  if (token) await revokeSession(token);
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearedSessionCookie(), "Cache-Control": "no-store" } });
});
