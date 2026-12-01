import { HttpError, apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { createFirstEntry, loadWritableTemplate, ownedPathId } from "@/modules/sheets/entries";
import { ENTRY_BODY_MAX_BYTES, assertExpectedStudent, entryResponse } from "@/modules/sheets/entries-http";
import { parseFirstSave } from "@/modules/sheets/entry-changes";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 첫 저장: 엔트리가 없는 학생이 처음 쓸 때 만든다(draft, version 1). 이미 있으면 409 version_conflict와 현재 엔트리.
// `ensure: true`면 내용이 없어도 빈 엔트리를 만든다(사진 첨부용, 이슈 109). 순서(ADR 0022 3절): 가드 → 소유자 조건 조회(403) → isOpen(423) → 형식 → 읽기 전용 409 → INSERT(템플릿 FOR KEY SHARE 아래).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const templateId = ownedPathId((await params).templateId);
  const template = await loadWritableTemplate(courseId, templateId);
  if (!(await isOpen((await params).courseId, template.mode, new Date()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  const { changes, ensure } = parseFirstSave(await readAuthJson(req, { maxBytes: ENTRY_BODY_MAX_BYTES }));
  const entry = await createFirstEntry({ studentId, courseId }, templateId, template.mode, changes, new Date(), ensure);
  return entryResponse(entry, entry.id === null ? 200 : 201); // 내용이 없으면 만들지 않는다(200, version 0의 empty)
});
