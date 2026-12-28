import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { listMyEntries } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string }> };

// 템플릿별 내 엔트리(게시·미보관·관찰기록 표가 아닌 템플릿). 저장한 적 없으면 version 0의 empty. teacher는 항상 {}(결정 L), 셀 메모는 결정 D로 거른다.
// 수행평가 탭이 닫혀 있으면 그 항목을 빼고 `closedTabs: ["assessment"]`를 싣는다(ADR 0024 2절).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertExpectedStudent(req, studentId);
  const closedTabs = await closedSheetTabs(courseId, now());
  return jsonNoStore({ entries: await listMyEntries(studentId, courseId, closedTabs), closedTabs });
});
