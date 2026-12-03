import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { listStudentTemplates } from "@/modules/sheets/templates";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string }> };

// 학생의 템플릿 목록: 내 강좌의 게시·미보관·관찰기록 표가 아닌 것만(ADR 0022 결정 H·K). 템플릿은 공유 라이브러리 데이터라 student_id가 아니라 강좌 조건을 건다.
// 수행평가 탭이 닫혀 있으면 그 항목을 빼고 `closedTabs: ["assessment"]`를 싣는다(ADR 0024 2절. 목록 전체를 423으로 막지 않는다).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { courseId } = await requireStudent((await params).courseId);
  const closedTabs = await closedSheetTabs(courseId, now());
  return jsonNoStore({ templates: await listStudentTemplates(courseId, closedTabs), closedTabs });
});
