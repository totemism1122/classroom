import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { loadOwnEntry, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent, entryResponse, parseIfMatch } from "@/modules/sheets/entries-http";
import { restoreVersion } from "@/modules/sheets/restore";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string; versionId: string }> };

// 이전 저장본으로 되돌리기(ADR 0035). 자동 저장(PATCH)과 같은 순서·같은 검사이고 `If-Match`는 미리 보기가 준 version이다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const entryId = ownedPathId((await params).entryId);
  const entry = await loadOwnEntry(studentId, courseId, entryId);
  if (!(await isOpen((await params).courseId, entry.template.mode, now()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  const expected = parseIfMatch(req);
  return entryResponse(await restoreVersion({ studentId, courseId }, entryId, (await params).versionId, expected));
});
