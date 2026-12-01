import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { deleteTemplate, getTemplate, updateTemplate } from "@/modules/sheets/templates";
import { TEMPLATE_BODY_MAX_BYTES, parseTemplatePatch } from "@/modules/sheets/templates-input";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 템플릿 한 건(문서 포함)·수정·삭제. 내 강좌의 템플릿만: 다른 강좌의 템플릿 id는 404이고, 남의 강좌 경로는 가드에서 403이다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, templateId } = await params;
  return jsonNoStore({ template: await getTemplate(teacherId, courseId, pathId(templateId, "템플릿")) });
});

// 제목·문서·게시(`published`)·보관(`archived`). 문서는 key 기준으로 병합하고 version을 올린다. 학생 기록이 있으면 결정 E·F의 변경은 400(issues).
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const patch = parseTemplatePatch(await readAuthJson(req, { maxBytes: TEMPLATE_BODY_MAX_BYTES }));
  const { courseId, templateId } = await params;
  return jsonNoStore({ template: await updateTemplate(teacherId, courseId, pathId(templateId, "템플릿"), patch) });
});

// 학생 기록이 없는 템플릿만 지운다. 있으면 409 has_entries.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, templateId } = await params;
  await deleteTemplate(teacherId, courseId, pathId(templateId, "템플릿"));
  return jsonNoStore({ ok: true });
});
