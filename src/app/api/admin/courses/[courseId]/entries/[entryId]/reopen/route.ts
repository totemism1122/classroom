import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { ownedPathId } from "@/modules/sheets/entries";
import { parseOptionalIfMatch } from "@/modules/sheets/entries-http";
import { reopenEntry } from "@/modules/sheets/teacher-writes";
import { parseReopen } from "@/modules/sheets/templates-input";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 재작성 허용: submitted·graded → draft. 내 강좌의 엔트리만(남의 것·없는 것은 403). 교사 쓰기는 학생의 열람 시간대와 무관하다.
// 마감이 지난 학생은 본문 `{ extendUntil }`로 연장을 함께 준다(ADR 0027 7절). 본문 없는 요청도 받는다.
// `If-Match`는 선택이고, 보냈는데 버전이 다르면 409 version_conflict와 current다(ADR 0022 3절, 이슈 367).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  // Content-Type이 없으면 본문 없는 요청이다(postEmpty). 있으면 JSON이어야 한다.
  const extendUntil = req.headers.has("content-type") ? parseReopen(await readAuthJson(req, { allowEmpty: true })) : null;
  const { courseId, entryId } = await params;
  const entry = await reopenEntry(teacherId, courseId, ownedPathId(entryId), parseOptionalIfMatch(req), extendUntil);
  const res = jsonNoStore({ entry });
  res.headers.set("ETag", `"${entry.version}"`);
  return res;
});
