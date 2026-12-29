import { apiRoute } from "@/lib/errors";
import { removeExtension, setExtension } from "@/modules/access/deadlines";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { parseExtension } from "@/modules/sheets/templates-input";

type Context = { params: Promise<{ courseId: string; templateId: string; studentId: string }> };

// 학생 한 명의 마감 연장(ADR 0027 2절). 내 강좌의 템플릿만(404), 주기는 이 강좌의 활성 학생만(404), 읽기 전용 학년도는 409.
export const PUT = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const until = parseExtension(await readAuthJson(req));
  const { courseId, templateId, studentId } = await params;
  return jsonNoStore({ extension: await setExtension(teacherId, courseId, pathId(templateId, "템플릿"), pathId(studentId, "학생"), until) });
});

export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, templateId, studentId } = await params;
  await removeExtension(teacherId, courseId, pathId(templateId, "템플릿"), pathId(studentId, "학생"));
  return jsonNoStore({ ok: true });
});
