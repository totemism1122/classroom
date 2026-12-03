import { withApiCsp } from "@/lib/csp";
import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { jsonNoStore } from "@/modules/courses/http";
import { addFirstAttachment, parseAttachmentSlot } from "@/modules/sheets/attachments";
import { loadWritableTemplate, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 엔트리가 아직 없는 학생의 첫 사진(ADR 0022 2절 이슈 109): 형식 검사를 통과한 뒤에만 같은 트랜잭션에서 엔트리를 만들고 첨부를 붙인다(실패하면 빈 엔트리가 남지 않는다).
// 순서: 가드 → 같은 사이트 → 기대 학생 헤더 → 템플릿 소유자 조건 조회(403) → isOpen(423) → 열·행 400 → 읽기 전용 409 → 분당·총량 → 형식·용량 → 템플릿 FOR KEY SHARE 아래 INSERT.
// 이 경로는 proxy의 matcher에서 빠져 있다(본문 복사 방지, ADR 0019). 그래서 응답의 CSP는 여기서 붙인다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const templateId = ownedPathId((await params).templateId);
  const template = await loadWritableTemplate(courseId, templateId);
  if (!(await isOpen((await params).courseId, template.mode, now()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  const created = await addFirstAttachment({ studentId, courseId }, template, parseAttachmentSlot(new URL(req.url)), req);
  const res = jsonNoStore(created, 201);
  res.headers.set("ETag", `"${created.entry.version}"`);
  return withApiCsp(res);
});
