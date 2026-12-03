import { apiRoute } from "@/lib/errors";
import { queryAuditLogs } from "@/modules/audit/read";
import { requireTeacher } from "@/modules/auth/guards";

// 감사 기록 조회(ADR 0023 2절). 강좌 경로가 아니므로 가드에 인자가 없고, 범위는 teacherId·role로 queryAuditLogs가 건다.
export const GET = apiRoute(async (req: Request) => {
  const teacher = await requireTeacher();
  return Response.json(await queryAuditLogs(teacher, new URL(req.url).searchParams), { headers: { "Cache-Control": "no-store" } });
});
