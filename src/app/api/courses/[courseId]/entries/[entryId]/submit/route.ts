import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { loadOwnEntry, ownedPathId, submitEntry } from "@/modules/sheets/entries";
import { assertExpectedStudent, entryResponse, parseOptionalIfMatch } from "@/modules/sheets/entries-http";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 제출: assessment만, 학생이 이 요청을 보낼 때만 submitted가 된다(시스템은 자동 제출하지 않는다). 본문 없음. If-Match는 선택(있으면 그 버전과 같을 때만).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const entryId = ownedPathId((await params).entryId);
  const entry = await loadOwnEntry(studentId, courseId, entryId);
  if (!(await isOpen((await params).courseId, entry.template.mode, now()))) throw new HttpError(423, "지금은 제출할 수 있는 시간이 아닙니다.", "closed");
  return entryResponse(await submitEntry({ studentId, courseId }, entryId, parseOptionalIfMatch(req)));
});
