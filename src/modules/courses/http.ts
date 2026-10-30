// 교사 관리 API 응답: 명단·코드가 실리므로 캐시하지 않는다.
export function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
