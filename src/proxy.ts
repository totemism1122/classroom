import { NextResponse, type NextRequest } from "next/server";
import { API_CSP, buildCsp, createNonce } from "@/lib/csp";

// CSP는 여기서만 정한다(ADR 0019). 거의 모든 응답이 거치므로(matcher 참조) HTML 응답에는 예외 없이 CSP가 하나 붙는다.
// 페이지: 요청마다 새 nonce로 정책을 만들어
//  - 요청 헤더로 넘기면 Next가 거기서 nonce를 읽어 자기 인라인 스크립트·청크 <script>에 붙이고,
//  - 응답 헤더로 내보내면 브라우저가 그 nonce만 실행한다.
// nonce는 렌더마다 달라야 하므로 모든 페이지가 요청 시점에 렌더돼야 한다(src/app/layout.tsx의 dynamic = "force-dynamic").
// /api/: nonce 없는 고정 정책(API_CSP). 없는 API 경로의 404도 앱 not-found HTML이 나가기 때문이다.
const dev = process.env.NODE_ENV === "development"; // next dev만. NODE_ENV가 비어 있어도 운영 쪽(unsafe-eval 없음)으로 기운다

const isApi = (pathname: string) => pathname === "/api" || pathname.startsWith("/api/");

export function proxy(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  if (isApi(request.nextUrl.pathname)) {
    requestHeaders.delete("content-security-policy"); // 들어온 값을 Next가 nonce 출처로 읽지 못하게 한다
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    response.headers.set("content-security-policy", API_CSP);
    return response;
  }
  const csp = buildCsp({ nonce: createNonce(), dev });
  requestHeaders.set("content-security-policy", csp); // 들어온 값은 믿지 않고 덮어쓴다
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", csp);
  return response;
}

// 빌드가 만든 정적 파일(청크·이미지 최적화)과 업로드 경로만 뺀다. API·favicon·미리 가져오기(next-router-prefetch) 요청도 거친다:
// 없는 경로는 404 HTML을 받고, 미리 가져오기 헤더만 붙인 문서 요청이 CSP 없는 HTML을 받는 우회를 막는다.
// 업로드 경로(교수 자료 업로드 files, 문항 그림 problem-images, 자료 첨부 materials/:id/files)를 뺀 이유: Next는 proxy를 지나는 요청의 본문을
// 메모리에 통째로 복사하고 experimental.proxyClientMaxBodySize(기본 10MB)를 넘는 뒤쪽은 잘라 버린다(node_modules/next의 getCloneableBody).
// 50MB 업로드가 깨지고, 한도를 50MB로 올리면 업로드 한 건마다 50MB를 복사하게 된다. 그래서 이 경로의 라우트가 응답에 API_CSP를 직접 붙인다(withApiCsp·errorResponse).
// matcher는 Next가 정적으로 읽어야 하므로 리터럴이어야 한다. 새 업로드 경로는 여기와 ADR 0019에 함께 더한다.
export const config = {
  matcher: ["/((?!_next/static|_next/image|api/admin/courses/[^/]+/(?:files|problem-images|materials/[^/]+/files)$).*)"],
};
