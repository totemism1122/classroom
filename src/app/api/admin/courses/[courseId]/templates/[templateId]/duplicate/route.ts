import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { duplicateTemplate } from "@/modules/sheets/templates";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 같은 강좌에 사본을 만든다(비공개·version 1·숨긴 열 제외). 본문 없음.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, templateId } = await params;
  return jsonNoStore({ template: await duplicateTemplate(teacherId, courseId, pathId(templateId, "템플릿")) }, 201);
});
