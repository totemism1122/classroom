import { withApiCsp } from "@/lib/csp";
import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { fileResponse } from "@/modules/files/serve";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { deleteAttachment, findStudentAttachment } from "@/modules/sheets/attachments";
import { loadOwnEntry, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent, entryResponse } from "@/modules/sheets/entries-http";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string; attachmentId: string }> };

// 내 사진 읽기: 내 엔트리의 내 첨부만(아니면 같은 403). <img src>가 부르므로 X-Student-Id를 요구하지 않는다 — 권한은 세션이 정한다(ADR 0022 2절 이슈 109).
// 읽기 전용 학년도와 무관하게 읽을 수 있고, 시간대는 수행평가 엔트리의 첨부만 닫힌 시간에 423이다(ADR 0024 2절. 소유자 조건 조회가 앞이라 남의 첨부·없는 id는 시간과 무관하게 403). 이 경로는 proxy의 matcher에서 빠져 있어 파일 응답의 sandbox 정책이 그대로 나간다(ADR 0019).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  const { entryId, attachmentId } = await params;
  const entry = await loadOwnEntry(studentId, courseId, ownedPathId(entryId));
  if ((await closedSheetTabs(courseId, now())).includes(entry.template.mode)) throw new HttpError(423, "지금은 열려 있는 시간이 아닙니다.", "closed");
  return fileResponse(req, await findStudentAttachment({ studentId, courseId }, entry.id, ownedPathId(attachmentId)));
});

// 첨부 한 개 지우기(셀에 붙이지 못한 업로드 취소). 셀이 가리키고 있으면 셀 값에서도 빼고 version을 올린다. 응답은 현재 엔트리와 ETag.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const entryId = ownedPathId((await params).entryId);
  const attachmentId = ownedPathId((await params).attachmentId);
  const entry = await loadOwnEntry(studentId, courseId, entryId);
  if (!(await isOpen((await params).courseId, entry.template.mode, now()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  return withApiCsp(entryResponse(await deleteAttachment({ studentId, courseId }, entryId, attachmentId)));
});
