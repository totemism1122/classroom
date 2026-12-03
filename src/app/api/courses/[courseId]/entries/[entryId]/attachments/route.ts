import { withApiCsp } from "@/lib/csp";
import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { jsonNoStore } from "@/modules/courses/http";
import { addAttachment, parseAttachmentSlot } from "@/modules/sheets/attachments";
import { loadOwnEntry, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 사진 한 장 올리기(ADR 0022 2절 이슈 109). 본문은 사진 바이트 그대로, 칸은 쿼리(column·row), 원본 이름은 name.
// 순서: 가드 → 같은 사이트 → 기대 학생 헤더 → 소유자 조건 조회(403) → isOpen(423) → 열·행 400 → 제출 뒤 403 → 읽기 전용 409 → 칸 한도 409 → 형식·용량 → INSERT.
// 이 경로는 proxy의 matcher에서 빠져 있다(본문 복사 방지, ADR 0019). 그래서 응답의 CSP는 여기서 붙인다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const entryId = ownedPathId((await params).entryId);
  const entry = await loadOwnEntry(studentId, courseId, entryId);
  if (!(await isOpen((await params).courseId, entry.template.mode, now()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  const attachment = await addAttachment({ studentId, courseId }, entry, parseAttachmentSlot(new URL(req.url)), req);
  return withApiCsp(jsonNoStore({ attachment }, 201));
});
