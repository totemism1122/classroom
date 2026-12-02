import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { pathId } from "@/modules/courses/input";
import { xlsxResponse } from "@/modules/sheets/export-http";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 학생 기록 xlsx(이슈 112, ADR 0022 2절): 내 강좌의 템플릿만, 읽기만 하므로 읽기 전용 학년도·보관 템플릿도 허용한다. 옵션은 layout·teacherColumns·hidden.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, templateId } = await params;
  return xlsxResponse(teacherId, courseId, pathId(templateId, "템플릿"), new URL(req.url));
});
