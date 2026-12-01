import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { listStudentTemplates } from "@/modules/sheets/templates";

type Context = { params: Promise<{ courseId: string }> };

// 학생의 템플릿 목록: 내 강좌의 게시·미보관·관찰기록 표가 아닌 것만(ADR 0022 결정 H·K). 템플릿은 공유 라이브러리 데이터라 student_id가 아니라 강좌 조건을 건다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { courseId } = await requireStudent((await params).courseId);
  return jsonNoStore({ templates: await listStudentTemplates(courseId) });
});
