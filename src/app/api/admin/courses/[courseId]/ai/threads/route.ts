import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { listCourseThreads, parseThreadQuery } from "@/modules/ai/admin";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 내 강좌 학생의 질문 기록(최근 것부터, 키셋 `cursor`·`limit`). 조건은 `course: { teacherId }`다: owner도 남의 강좌는 403(ADR 0014).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore(await listCourseThreads(teacherId, (await params).courseId, parseThreadQuery(new URL(req.url).searchParams)));
});
