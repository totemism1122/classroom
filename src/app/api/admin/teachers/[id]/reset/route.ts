import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireOwner } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { resetTeacher } from "@/modules/auth/teacher-accounts";

type Context = { params: Promise<{ id: string }> };

// 새 임시 비밀번호 발급: 그 교사의 세션을 모두 폐기하고 첫 로그인 절차(비밀번호 교체)로 되돌린다(owner 전용).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  assertSameSiteRequest(req);
  const issued = await resetTeacher(teacherId, (await params).id, now());
  return Response.json(issued, { headers: { "Cache-Control": "no-store" } });
});
