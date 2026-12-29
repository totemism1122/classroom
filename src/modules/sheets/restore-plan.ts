// 저장본으로 되돌리기의 차이 계산(ADR 0035 3절). DB 없음. 만든 변경은 자동 저장과 같은 검사·적용 함수를 지난다.
// 하나의 규칙: 지금 값을 같은 규칙으로 다시 넣을 수 없으면 그 칸은 그대로 둔다(덮어쓰거나 지우면 되돌아올 수 없다).

import { canonical } from "./canonical";
import { isValidRowId, presetProblemId, studentColumns, validateCellValue } from "./cells";
import { sameCell } from "./client/changes";
import { applyEntryChanges, type EntryChanges } from "./entry-changes";
import { presentProblemRef, type ProblemStates } from "./problem-cells";
import { jsonbTextBytes } from "./schema";
import { LIMITS, type EntryData, type SheetColumn, type TemplateSchema } from "./types";

export type Skipped = { rowId: string; rowNumber: number; label: string; reason: string };
/** kept: 저장본에 없지만 남는 행, recreated: 다시 만들지만 사진은 없는 행, photo: 지금 사진이 그대로인 행 */
export type RowNote = "kept" | "recreated" | "photo";

const KEEP_CURRENT = "지금 값은 다시 넣을 수 없어 그대로 둡니다.";
const KEEP_OLD = "저장본의 값을 지금 양식에 넣을 수 없어 그대로 둡니다.";

export function planRestore(schema: TemplateSchema, current: EntryData, target: EntryData, states: ProblemStates, attachedRows: ReadonlySet<string>) {
  const visible = studentColumns(schema);
  const columns = visible.filter((c) => c.type !== "image");
  const known = new Set(visible.map((c) => c.key));
  const hasPhoto = (cells: Record<string, unknown>) => visible.some((c) => c.type === "image" && Array.isArray(cells[c.key]) && (cells[c.key] as unknown[]).length > 0);
  const fits = (column: SheetColumn, value: unknown) =>
    value === undefined || (validateCellValue(column, value).ok && (column.type !== "problem_ref" || presentProblemRef(value, states)?.state === "open"));

  const now = new Map((current.rows ?? []).map((r) => [r.id, r.cells]));
  const old = new Map((target.rows ?? []).filter((r) => isValidRowId(schema, r.id)).map((r) => [r.id, r.cells]));
  const growable = schema.rowMode === "growable";

  const changes: EntryChanges = { cells: [], rows: { add: growable ? [...old.keys()].filter((id) => !now.has(id)) : [], remove: [], order: [] } };
  const kept: string[] = [];
  const skipped: Omit<Skipped, "rowNumber">[] = [];
  for (const rowId of new Set([...now.keys(), ...old.keys()])) {
    const cells = now.get(rowId) ?? {};
    const before = old.get(rowId);
    if (growable && before === undefined) {
      // 넣을 수 없는 값·보이지 않는 열의 값·첨부가 있는 행은 지우지 않는다.
      const stays = attachedRows.has(rowId) || Object.keys(cells).some((key) => !known.has(key)) || columns.some((c) => !fits(c, cells[c.key]));
      (stays ? kept : changes.rows.remove).push(rowId);
      continue;
    }
    for (const column of columns) {
      const value = before?.[column.key];
      if (presetProblemId(column, rowId) !== undefined || sameCell(cells[column.key] ?? null, value ?? null)) continue;
      const reason = !fits(column, cells[column.key]) ? KEEP_CURRENT : !fits(column, value) ? KEEP_OLD : null;
      if (reason) skipped.push({ rowId, label: column.label, reason });
      else changes.cells.push({ rowId, key: column.key, value: value ?? null });
    }
  }

  let result = applyEntryChanges(schema, current, changes, Infinity);
  if (growable) {
    // 저장본의 순서가 먼저, 남긴 행은 뒤.
    const ids = result.rows.map((r) => r.id);
    const order = [...old.keys(), ...ids.filter((id) => !old.has(id))];
    if (canonical(order) !== canonical(ids)) {
      changes.rows.order = order;
      result = applyEntryChanges(schema, current, changes, Infinity);
    }
  }

  const rowNotes: Record<string, RowNote> = {};
  for (const { id } of result.rows) {
    if (kept.includes(id)) rowNotes[id] = "kept";
    else if (now.has(id)) {
      if (hasPhoto(now.get(id)!)) rowNotes[id] = "photo";
    } else if (hasPhoto(old.get(id) ?? {})) rowNotes[id] = "recreated";
  }
  // 지워지는 행의 지금 번호와, 남는 행끼리의 순서가 바뀌는지(미리 보기가 말한다).
  const currentIds = [...now.keys()];
  const removedRows = changes.rows.remove.map((id) => currentIds.indexOf(id) + 1).sort((a, b) => a - b);
  const reordered = growable && canonical(currentIds.filter((id) => result.rows.some((r) => r.id === id))) !== canonical(result.rows.map((r) => r.id).filter((id) => now.has(id)));
  const numberOf = (rowId: string) => (growable ? result.rows.findIndex((r) => r.id === rowId) + 1 : Number(rowId.slice(1)));
  return {
    changes,
    result,
    skipped: skipped.map((s): Skipped => ({ ...s, rowNumber: numberOf(s.rowId) })),
    rowNotes,
    removedRows,
    reordered,
    tooManyRows: growable && result.rows.length > LIMITS.growableRows,
    tooLarge: jsonbTextBytes(result) > LIMITS.entryDataBytes,
  };
}
