import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { unlinkStudents } from "@/modules/courses/links";

type Context = { params: Promise<{ linkId: string }> };

export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher();
  assertSameSiteRequest(req);
  await unlinkStudents(teacherId, pathId((await params).linkId, "묶음"));
  return jsonNoStore({ ok: true });
});
