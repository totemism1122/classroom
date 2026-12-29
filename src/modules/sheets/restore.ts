// 학생의 저장본 목록·미리 보기·되돌리기(ADR 0035). 차이 계산은 restore-plan.ts, 쓰기와 검사는 자동 저장과 같은 writeEntryChanges.
// teacher_json·점수·제출·채점 시각은 읽지 않고, 응답은 entries/mine과 같은 거르기(visibleRows)를 지난다.

import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { dataOf, forbidden, ownedPathId, schemaOf, snapshotBeforeRestore, visibleRows, writeEntryChanges, type EntryRow, type EntryView, type Scope } from "./entries";
import { loadProblemStates, problemRefIds } from "./problem-cells";
import { planRestore } from "./restore-plan";
import type { EntryData } from "./types";

/** 학생에게 보이는 저장본의 사유. 채점·재작성 허용 때의 것은 보이지 않는다. */
const LISTED: ("periodic" | "submit" | "restore")[] = ["periodic", "submit", "restore"];
const listed = (scope: Scope, entryId: string) => ({ entryId, studentId: scope.studentId, reason: { in: LISTED } });

export async function listVersions(scope: Scope, entry: EntryRow) {
  const versions = await db.sheetEntryVersion.findMany({ where: listed(scope, entry.id), orderBy: { version: "desc" }, select: { id: true, createdAt: true, reason: true } });
  return versions.map((v) => ({ id: v.id, savedAt: v.createdAt.toISOString(), submitted: v.reason === "submit", beforeRestore: v.reason === "restore" }));
}

type Client = Pick<Prisma.TransactionClient, "sheetEntryVersion" | "entryAttachment" | "problem">;

/** 저장본과 지금 행의 차이. 미리 보기와 되돌리기가 같은 함수로 만든다. */
async function planFor(client: Client, scope: Scope, entry: EntryRow, versionId: string) {
  const version = await client.sheetEntryVersion.findFirst({ where: { id: ownedPathId(versionId), ...listed(scope, entry.id) }, select: { dataJson: true, createdAt: true } });
  if (!version) throw forbidden();
  const schema = schemaOf(entry.template);
  const current = dataOf(entry);
  const target = version.dataJson as EntryData;
  const states = await loadProblemStates(client, scope.courseId, problemRefIds(schema, [current, target]));
  const attached = await client.entryAttachment.findMany({ where: { entryId: entry.id, studentId: scope.studentId }, select: { rowId: true } });
  return { schema, states, savedAt: version.createdAt.toISOString(), ...planRestore(schema, current, target, states, new Set(attached.map((a) => a.rowId))) };
}

/** 되돌렸을 때의 내용. 쓰지 않는다. */
export async function previewRestore(scope: Scope, entry: EntryRow, versionId: string) {
  const plan = await planFor(db, scope, entry, versionId);
  return {
    version: entry.version,
    savedAt: plan.savedAt,
    rows: visibleRows(plan.schema, plan.result, plan.states),
    skipped: plan.skipped.map(({ rowNumber, label, reason }) => ({ rowNumber, label, reason })),
    rowNotes: plan.rowNotes,
    changedCells: plan.changes.cells.map(({ rowId, key }) => ({ rowId, key })),
    removedRows: plan.removedRows,
    addedRows: plan.changes.rows.add.length,
    reordered: plan.reordered,
    tooManyRows: plan.tooManyRows,
    tooLarge: plan.tooLarge,
  };
}

/** 저장본의 내용으로 되돌린다. 내용이 바뀌면 직전 상태를 저장본으로 남긴다. */
export function restoreVersion(scope: Scope, entryId: string, versionId: string, expected: number, at?: Date): Promise<EntryView> {
  return writeEntryChanges(scope, entryId, expected, async (tx, row) => (await planFor(tx, scope, row, versionId)).changes, {
    at,
    beforeWrite: (tx, row, when) => snapshotBeforeRestore(tx, scope.studentId, row, when),
  });
}
