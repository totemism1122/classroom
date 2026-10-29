import { apiRoute } from "@/lib/errors";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { clearedSessionCookie, revokeSession } from "@/modules/auth/session";

// 세션이 없어도 쿠키만 지우고 204를 돌려준다(ADR 0010).
export const POST = apiRoute(async (req: Request) => {
  const token = sessionTokenFrom(parseCookieHeader(req.headers.get("cookie")));
  if (token) await revokeSession(token);
  return new Response(null, { status: 204, headers: { "Set-Cookie": clearedSessionCookie(), "Cache-Control": "no-store" } });
});
