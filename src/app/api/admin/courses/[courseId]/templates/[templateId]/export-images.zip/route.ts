import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { pathId } from "@/modules/courses/input";
import { imagesZipResponse } from "@/modules/sheets/export-http";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 학생이 셀에 붙인 사진 원본 zip(이슈 112, ADR 0022 2절): xlsx 사진 셀의 문구와 같은 이름으로 스트리밍한다. 옵션은 hidden뿐.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, templateId } = await params;
  return imagesZipResponse(teacherId, courseId, pathId(templateId, "템플릿"), new URL(req.url));
});
