import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { listMyEntries } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";

type Context = { params: Promise<{ courseId: string }> };

// 템플릿별 내 엔트리(게시·미보관·관찰기록 표가 아닌 템플릿). 저장한 적 없으면 version 0의 empty. teacher는 항상 {}(결정 L), 셀 메모는 결정 D로 거른다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertExpectedStudent(req, studentId);
  return jsonNoStore({ entries: await listMyEntries(studentId, courseId) });
});
