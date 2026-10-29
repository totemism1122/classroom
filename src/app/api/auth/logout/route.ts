import { db } from "@/lib/db";
import { apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { REMEMBER_COOKIE, clearedRememberCookie, revokeRememberByCookie } from "@/modules/auth/remember";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { clearedSessionCookie, revokeSession } from "@/modules/auth/session";

// 세션이 없어도 쿠키만 지우고 204를 돌려준다(ADR 0010). 다른 사이트가 사용자를 로그아웃시키지 못하도록 Origin·Sec-Fetch-Site를 본다.
// 이 기기의 remember 토큰도 같은 트랜잭션에서 폐기한다(ADR 0013). 다른 기기의 토큰은 건드리지 않는다. 도난 판정은 하지 않는다.
// 서버 쪽 폐기가 실패해도 쿠키 삭제 헤더는 나간다(500 응답에도 싣는다).
export const POST = apiRoute(async (req: Request) => {
  assertSameSiteRequest(req);
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const token = sessionTokenFrom(cookies);
  const rememberValue = cookies.get(REMEMBER_COOKIE)?.value;

  let res: Response;
  try {
    const at = now();
    await db.$transaction(async (tx) => {
      // 잠금 순서: remember 토큰 → 세션 (도난 처리와 교차 대기하지 않게, ADR 0013 '잠금')
      await revokeRememberByCookie(rememberValue, at, tx);
      if (token) await revokeSession(token, at, tx);
    });
    res = new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error(error);
    res = errorResponse(500, "internal", "서버 오류가 발생했습니다.");
  }
  res.headers.append("Set-Cookie", clearedSessionCookie());
  res.headers.append("Set-Cookie", clearedRememberCookie());
  return res;
});
