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

// Cookie 요청 헤더를 쿠키 저장소 모양으로 바꾼다. Request만 있는 곳(auth/* 라우트)에서 sessionTokenFrom과 함께 쓴다.
// 같은 이름이 여러 번 오면 첫 값을 쓴다.
export function parseCookieHeader(header: string | null): CookieStore {
  const values = new Map<string, string>();
  for (const pair of (header ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    if (name && !values.has(name)) values.set(name, pair.slice(eq + 1).trim());
  }
  return { get: (name) => (values.has(name) ? { value: values.get(name)! } : undefined) };
}
