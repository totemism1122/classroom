import { HttpError, apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireStudent } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { isOpen } from "@/modules/access";
import { loadOwnEntry, ownedPathId, saveEntryChanges } from "@/modules/sheets/entries";
import { ENTRY_BODY_MAX_BYTES, assertExpectedStudent, entryResponse, parseIfMatch } from "@/modules/sheets/entries-http";
import { parseEntryChanges } from "@/modules/sheets/entry-changes";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 자동 저장: 바뀐 셀·행 연산만. `If-Match: "<version>"` 필수(없으면 400 if_match_required), 버전이 다르면 409 version_conflict와 current.
// 순서(ADR 0022 3절): 가드 → 소유자 조건 조회(403) → isOpen(423) → 형식 400 → teacherOnly 403 → 제출 뒤 403 → data 1MiB 초과 413·가변 행 500개 초과 400 `too_many_rows`(적용 결과로 판정해 teacherOnly 403·entry_locked 403 뒤) → 읽기 전용 409 → 버전 409.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertSameSiteRequest(req);
  assertExpectedStudent(req, studentId);
  const entryId = ownedPathId((await params).entryId);
  const entry = await loadOwnEntry(studentId, courseId, entryId);
  if (!(await isOpen((await params).courseId, entry.template.mode, now()))) throw new HttpError(423, "지금은 작성할 수 있는 시간이 아닙니다.", "closed");
  const expected = parseIfMatch(req);
  const changes = parseEntryChanges(await readAuthJson(req, { maxBytes: ENTRY_BODY_MAX_BYTES }));
  return entryResponse(await saveEntryChanges({ studentId, courseId }, entryId, expected, changes));
});
