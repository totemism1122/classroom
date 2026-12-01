import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { createTemplate, listTemplates } from "@/modules/sheets/templates";
import { TEMPLATE_BODY_MAX_BYTES, parseArchivedFilter, parseTemplateCreate } from "@/modules/sheets/templates-input";

type Context = { params: Promise<{ courseId: string }> };

// 내 강좌의 템플릿 목록(게시 여부와 상관없이 모두, `?archived=exclude|include|only`로 보관함을 고른다)과 새 템플릿.
// 새 템플릿은 비공개로 시작하고 version은 1로 강제한다(ADR 0022 1절).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const archived = parseArchivedFilter(new URL(req.url).searchParams.get("archived"));
  return jsonNoStore({ templates: await listTemplates(teacherId, (await params).courseId, archived) });
});

export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const input = parseTemplateCreate(await readAuthJson(req, { maxBytes: TEMPLATE_BODY_MAX_BYTES }));
  return jsonNoStore({ template: await createTemplate(teacherId, (await params).courseId, input) }, 201);
});
