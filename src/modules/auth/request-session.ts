import { cookies } from "next/headers";
import { SESSION_COOKIE } from "./session";

// 요청 쿠키에서 세션 토큰을 읽는 유일한 곳. 라우트 핸들러·서버 컴포넌트 양쪽에서 쓸 수 있다.
// 테스트는 이 모듈만 대체해 쿠키 값을 주입한다.
export async function readSessionToken(): Promise<string | undefined> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return value || undefined;
}
