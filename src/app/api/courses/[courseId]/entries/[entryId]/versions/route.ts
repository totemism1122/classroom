import { HttpError, apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { loadOwnEntry, ownedPathId } from "@/modules/sheets/entries";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";
import { listVersions } from "@/modules/sheets/restore";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string; entryId: string }> };

// 내 저장본 목록(ADR 0035). 읽기의 시간 규칙은 entries/mine과 같다(수행평가만 닫힌 시간에 423).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  assertExpectedStudent(req, studentId);
  const entry = await loadOwnEntry(studentId, courseId, ownedPathId((await params).entryId));
  if ((await closedSheetTabs(courseId, now())).includes(entry.template.mode)) throw new HttpError(423, "지금은 열려 있는 시간이 아닙니다.", "closed");
  return Response.json({ versions: await listVersions({ studentId, courseId }, entry) });
});
