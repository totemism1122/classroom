import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireOwner } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { disableTeacher } from "@/modules/auth/teacher-accounts";

type Context = { params: Promise<{ id: string }> };

// 교사 비활성화: 로그인을 막고 세션을 모두 폐기한다. 자기 자신은 403 (owner 전용).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  assertSameSiteRequest(req);
  const teacher = await disableTeacher(teacherId, (await params).id, now());
  return Response.json({ teacher }, { headers: { "Cache-Control": "no-store" } });
});
