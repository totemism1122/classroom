// 학생의 저장본 목록과 미리 보기(ADR 0035 4절). 차이 계산은 restore-plan.ts.
// teacher_json·점수·제출·채점 시각은 읽지 않고, 응답은 entries/mine과 같은 거르기(visibleRows)를 지난다.

import { db } from "@/lib/db";
import { dataOf, forbidden, ownedPathId, schemaOf, visibleRows, type EntryRow, type Scope } from "./entries";
import { loadProblemStates, problemRefIds } from "./problem-cells";
import { planRestore } from "./restore-plan";
import type { EntryData } from "./types";

/** 학생에게 보이는 저장본의 사유. 채점·재작성 허용 때의 것은 보이지 않는다. */
const LISTED: ("periodic" | "submit")[] = ["periodic", "submit"];
const listed = (scope: Scope, entryId: string) => ({ entryId, studentId: scope.studentId, reason: { in: LISTED } });

export async function listVersions(scope: Scope, entry: EntryRow) {
  const versions = await db.sheetEntryVersion.findMany({ where: listed(scope, entry.id), orderBy: { version: "desc" }, select: { id: true, createdAt: true, reason: true } });
  return versions.map((v) => ({ id: v.id, savedAt: v.createdAt.toISOString(), submitted: v.reason === "submit" }));
}

/** 되돌렸을 때의 내용. 쓰지 않는다. */
export async function previewRestore(scope: Scope, entry: EntryRow, versionId: string) {
  const version = await db.sheetEntryVersion.findFirst({ where: { id: ownedPathId(versionId), ...listed(scope, entry.id) }, select: { dataJson: true, createdAt: true } });
  if (!version) throw forbidden();
  const schema = schemaOf(entry.template);
  const current = dataOf(entry);
  const target = version.dataJson as EntryData;
  const states = await loadProblemStates(db, scope.courseId, problemRefIds(schema, [current, target]));
  const attached = await db.entryAttachment.findMany({ where: { entryId: entry.id, studentId: scope.studentId }, select: { rowId: true } });
  const plan = planRestore(schema, current, target, states, new Set(attached.map((a) => a.rowId)));
  return {
    version: entry.version,
    savedAt: version.createdAt.toISOString(),
    rows: visibleRows(schema, plan.result, states),
    skipped: plan.skipped.map(({ rowNumber, label, reason }) => ({ rowNumber, label, reason })),
    rowNotes: plan.rowNotes,
    tooManyRows: plan.tooManyRows,
    tooLarge: plan.tooLarge,
  };
}
