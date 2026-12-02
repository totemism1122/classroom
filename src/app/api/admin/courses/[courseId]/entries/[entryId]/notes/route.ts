import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { saveNote } from "@/modules/sheets/cell-notes";
import { ownedPathId } from "@/modules/sheets/entries";
import { parseNoteCreate } from "@/modules/sheets/teacher-input";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 셀 메모 쓰기(upsert): 셀당 하나. 학생 열에만(teacherOnly·숨긴 열·모르는 열은 400). 없으면 201, 있으면 본문을 바꿔 200. 엔트리 version은 올리지 않는다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId } = await params;
  const input = parseNoteCreate(await readAuthJson(req, { maxBytes: 16 * 1024 }));
  const { note, created } = await saveNote(teacherId, courseId, ownedPathId(entryId), input);
  return jsonNoStore({ note }, created ? 201 : 200);
});
