import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, createNonce } from "@/lib/csp";

// CSP는 여기서만 정한다(ADR 0019). 요청마다 새 nonce로 정책을 만들어
//  - 요청 헤더로 넘기면 Next가 거기서 nonce를 읽어 자기 인라인 스크립트·청크 <script>에 붙이고,
//  - 응답 헤더로 내보내면 브라우저가 그 nonce만 실행한다.
// nonce는 렌더마다 달라야 하므로 모든 페이지가 요청 시점에 렌더돼야 한다(src/app/layout.tsx의 dynamic = "force-dynamic").
const dev = process.env.NODE_ENV === "development"; // next dev만. NODE_ENV가 비어 있어도 운영 쪽(unsafe-eval 없음)으로 기운다

export function proxy(request: NextRequest) {
  const csp = buildCsp({ nonce: createNonce(), dev });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("content-security-policy", csp); // 들어온 값은 믿지 않고 덮어쓴다
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", csp);
  return response;
}

// 페이지 요청에만 건다. API는 JSON이라 CSP가 필요 없고, 정적 파일은 문서가 아니다.
// next-router-prefetch(링크 미리 가져오기)는 문서가 아니라 RSC 조각이라 뺀다.
export const config = {
  matcher: [{ source: "/((?!api/|_next/static|_next/image|favicon.ico).*)", missing: [{ type: "header", key: "next-router-prefetch" }] }],
};
