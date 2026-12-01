import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { ownedPathId, reopenEntry } from "@/modules/sheets/entries";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 재작성 허용: submitted·graded → draft. 내 강좌의 엔트리만(남의 것·없는 것은 403). 교사 쓰기는 학생의 열람 시간대와 무관하다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId } = await params;
  const entry = await reopenEntry(teacherId, courseId, ownedPathId(entryId));
  const res = jsonNoStore({ entry });
  res.headers.set("ETag", `"${entry.version}"`);
  return res;
});
