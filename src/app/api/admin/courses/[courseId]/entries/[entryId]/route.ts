import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { ownedPathId } from "@/modules/sheets/entries";
import { ENTRY_BODY_MAX_BYTES, entryResponse, parseIfMatch } from "@/modules/sheets/entries-http";
import { getTeacherEntry } from "@/modules/sheets/teacher-entries";
import { parseTeacherChanges } from "@/modules/sheets/teacher-input";
import { saveTeacherChanges } from "@/modules/sheets/teacher-writes";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 교사 보기: 내 강좌 엔트리만(남의 것·없는 것은 403). teacherOnly 값·점수·모든 메모를 싣는다(학생 응답에는 없다, 결정 L·M·D). 읽기 전용 학년도에서도 읽을 수 있다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, entryId } = await params;
  const detail = await getTeacherEntry(teacherId, courseId, ownedPathId(entryId));
  const res = jsonNoStore(detail);
  res.headers.set("ETag", `"${detail.entry.version}"`);
  return res;
});

// 교사 쓰기: teacherOnly 열과 엔트리 총점(`score`)만(학생 열은 403 student_column, 절대 규칙 4). `If-Match` 필수, 버전이 다르면 409 version_conflict와 current.
// 시간대 검사는 없다(채점은 마감 뒤에 한다, ADR 0022 5절). 읽기 전용 학년도는 409.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, entryId } = await params;
  const expected = parseIfMatch(req);
  const changes = parseTeacherChanges(await readAuthJson(req, { maxBytes: ENTRY_BODY_MAX_BYTES }));
  return entryResponse(await saveTeacherChanges(teacherId, courseId, ownedPathId(entryId), expected, changes));
});
