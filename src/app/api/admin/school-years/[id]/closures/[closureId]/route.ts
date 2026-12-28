import { apiRoute } from "@/lib/errors";
import { requireOwner } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { removeClosure } from "@/modules/courses/school-closures";

type Context = { params: Promise<{ id: string; closureId: string }> };

// 휴업일 하나를 지운다(owner만). 읽기 전용 학년도 409 read_only, 그 학년도의 것이 아니면 404.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  assertSameSiteRequest(req);
  const { id, closureId } = await params;
  await removeClosure(teacherId, pathId(id, "학년도"), pathId(closureId, "휴업일"));
  return jsonNoStore({ ok: true });
});
