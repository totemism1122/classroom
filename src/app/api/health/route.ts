import { db } from "@/lib/db";
import { apiRoute, errorResponse } from "@/lib/errors";

// ADR 0010: 세션 이전의 점검용 라우트라 가드 예외다. 내부 정보는 응답에 싣지 않는다.
export const dynamic = "force-dynamic";

export const GET = apiRoute(async () => {
  try {
    await db.$queryRaw`SELECT 1`;
  } catch {
    return errorResponse(503, "unavailable", "데이터베이스에 연결할 수 없습니다.");
  }
  return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
});
