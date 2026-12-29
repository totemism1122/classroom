import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { myPhotosZipResponse } from "@/modules/sheets/student-export";

type Context = { params: Promise<{ courseId: string }> };

// 학생 본인의 내 작성 자료(ADR 0028 7절). 학생 id는 세션에서만 온다. 링크로 받으므로 X-Student-Id는 요구하지 않는다(첨부 읽기와 같다).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  return myPhotosZipResponse(studentId, courseId, new URL(req.url));
});
