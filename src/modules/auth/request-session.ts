import { cookies } from "next/headers";
import { SESSION_COOKIE } from "./session";

type CookieStore = { get(name: string): { value: string } | undefined };

// 쿠키 저장소에서 세션 토큰을 꺼내는 순수 함수. Next의 cookies() 없이 쿠키 이름 처리를 시험할 수 있다.
export function sessionTokenFrom(store: CookieStore): string | undefined {
  return store.get(SESSION_COOKIE)?.value || undefined;
}

// 요청 쿠키에서 세션 토큰을 읽는 유일한 곳. 라우트 핸들러·서버 컴포넌트 양쪽에서 쓸 수 있다.
// 가드 시험은 이 모듈만 대체해 쿠키 값을 주입한다.
export async function readSessionToken(): Promise<string | undefined> {
  return sessionTokenFrom(await cookies());
}
