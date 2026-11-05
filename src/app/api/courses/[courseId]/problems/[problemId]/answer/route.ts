import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { getStudentAnswer } from "@/modules/problems/problems";

type Context = { params: Promise<{ courseId: string; problemId: string }> };

// "확인": 정답과(해설이 공개된 난이도면) 해설을 렌더한 HTML로 준다. 해설이 비공개면 응답에 solutionHtml 필드가 없다(ADR 0018 2절).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireStudent((await params).courseId);
  const { courseId, problemId } = await params;
  return jsonNoStore(await getStudentAnswer(courseId, problemId));
});
