import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { loadOwnEntry, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";
import { previewRestore } from "@/modules/sheets/restore";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string; versionId: string }> };

// 저장본 미리 보기(ADR 0035): 되돌렸을 때의 내용. 시간 규칙은 목록과 같다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertExpectedStudent(req, studentId);
  const entry = await loadOwnEntry(studentId, courseId, ownedPathId((await params).entryId));
  if ((await closedSheetTabs(courseId, now())).includes(entry.template.mode)) throw new HttpError(423, "지금은 열려 있는 시간이 아닙니다.", "closed");
  return Response.json(await previewRestore({ studentId, courseId }, entry, (await params).versionId));
});
