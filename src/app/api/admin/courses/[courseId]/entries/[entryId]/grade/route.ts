import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { ownedPathId } from "@/modules/sheets/entries";
import { entryResponse, parseOptionalIfMatch } from "@/modules/sheets/entries-http";
import { gradeEntry } from "@/modules/sheets/teacher-writes";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 채점 완료: submitted → graded만(관찰기록 표는 empty·draft도). 내 강좌의 엔트리만, 읽기 전용 학년도는 409, 그 밖의 상태는 409 not_gradable. `If-Match`는 선택. audit sheet.grade.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId } = await params;
  return entryResponse(await gradeEntry(teacherId, courseId, ownedPathId(entryId), parseOptionalIfMatch(req)));
});
