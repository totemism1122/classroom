import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { deleteNote, updateNote } from "@/modules/sheets/cell-notes";
import { ownedPathId } from "@/modules/sheets/entries";
import { parseNotePatch } from "@/modules/sheets/teacher-input";

type Context = { params: Promise<{ courseId: string; entryId: string; noteId: string }> };

// 메모 본문 고치기·지우기: 이 엔트리의 메모만(없거나 남의 것은 403). 읽기 전용 학년도는 409.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId, noteId } = await params;
  const { body } = parseNotePatch(await readAuthJson(req, { maxBytes: 16 * 1024 }));
  return jsonNoStore({ note: await updateNote(teacherId, courseId, ownedPathId(entryId), ownedPathId(noteId), body) });
});

export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId, noteId } = await params;
  await deleteNote(teacherId, courseId, ownedPathId(entryId), ownedPathId(noteId));
  return jsonNoStore({ ok: true });
});
