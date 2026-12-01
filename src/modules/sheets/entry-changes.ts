// 학생 엔트리 쓰기 본문의 검사와 적용(ADR 0022 3절). DB·HTTP 없음, 오류는 HttpError.
//   본문: { cells: [{ rowId, key, value }], rows?: { add?: [{ id }], remove?: [rowId], order?: [rowId] } }
// 검사 순서(3절 ④⑤): ④ 형식(400: 본문 모양·모르는/삭제된 열·행 id·값 형식·고정 행의 rows 연산)이 모두 끝난 뒤 ⑤ teacherOnly 열이 있으면 403.
// 적용 순서: rows.add → cells → rows.remove → rows.order. 같은 요청에서 지운 행은 지워진다(행 연산은 멱등: 이미 있는 id 추가·없는 id 삭제는 건너뛴다).
// cells가 가리키는 행이 없으면 만든다(오프라인에서 쌓은 변경을 409 뒤에 그대로 다시 보낼 수 있게, 자기 변경이 이긴다는 병합 규칙과 같다).

import { HttpError } from "@/lib/errors";
import { invalid } from "@/modules/courses/input";
import { isValidRowId, resolveWritableColumn, validateCellValue } from "./cells";
import { LIMITS, type EntryData, type TemplateSchema } from "./types";

export type CellChange = { rowId: string; key: string; value: unknown };
export type EntryChanges = {
  cells: CellChange[];
  rows: { add: string[]; remove: string[]; order: string[] };
};

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

const BODY_KEYS = ["cells", "rows"];
const ROW_KEYS = ["add", "remove", "order"];

function onlyKnownKeys(value: Raw, allowed: string[], path: string): void {
  const extra = Object.keys(value).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw invalid(`${path}에 알 수 없는 항목이 있습니다: ${extra}`);
}

function stringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw invalid(`${path}은(는) 행 id의 목록이어야 합니다.`);
  return value as string[];
}

/** 요청 본문(JSON 객체)을 모양만 검사해 정리한다. 열·값·행 id의 의미 검사는 checkEntryChanges가 한다. */
export function parseEntryChanges(body: Raw): EntryChanges {
  onlyKnownKeys(body, BODY_KEYS, "본문");
  const rawCells = body.cells ?? [];
  if (!Array.isArray(rawCells)) throw invalid("cells는 배열이어야 합니다.");
  const cells = rawCells.map((cell, i): CellChange => {
    if (!isObject(cell)) throw invalid(`cells[${i}]은(는) 객체여야 합니다.`);
    onlyKnownKeys(cell, ["rowId", "key", "value"], `cells[${i}]`);
    if (typeof cell.rowId !== "string" || typeof cell.key !== "string") throw invalid(`cells[${i}]에는 rowId와 key(문자열)가 필요합니다.`);
    if (!Object.hasOwn(cell, "value")) throw invalid(`cells[${i}]에는 value가 필요합니다(지우려면 null).`);
    return { rowId: cell.rowId, key: cell.key, value: cell.value };
  });

  const rawRows = body.rows ?? {};
  if (!isObject(rawRows)) throw invalid("rows는 객체여야 합니다.");
  onlyKnownKeys(rawRows, ROW_KEYS, "rows");
  const add = rawRows.add ?? [];
  if (!Array.isArray(add) || !add.every((r) => isObject(r) && typeof r.id === "string" && Object.keys(r).every((k) => k === "id"))) {
    throw invalid("rows.add는 { id } 객체의 목록이어야 합니다.");
  }
  return {
    cells,
    rows: {
      add: (add as { id: string }[]).map((r) => r.id),
      remove: stringList(rawRows.remove ?? [], "rows.remove"),
      order: stringList(rawRows.order ?? [], "rows.order"),
    },
  };
}

/**
 * 첫 저장 본문: PATCH와 같은 본문에 `ensure`(불리언, 선택)를 더한 것. ensure: true면 내용이 없어도 빈 엔트리를 만든다(ADR 0022 2절 이슈 109, 사진을 올리기 위한 엔트리).
 */
export function parseFirstSave(body: Raw): { changes: EntryChanges; ensure: boolean } {
  const { ensure, ...rest } = body;
  if (ensure !== undefined && typeof ensure !== "boolean") throw invalid("ensure는 true 또는 false여야 합니다.");
  return { changes: parseEntryChanges(rest), ensure: ensure === true };
}

/** 3절 ④⑤: 형식을 모두 보고(400) 그다음 teacherOnly 열 쓰기를 거부한다(403). 값은 유형별로 정규화해서 돌려준다. */
export function checkEntryChanges(schema: TemplateSchema, changes: EntryChanges): EntryChanges {
  const hasRowOps = changes.rows.add.length + changes.rows.remove.length + changes.rows.order.length > 0;
  if (hasRowOps && schema.rowMode === "fixed") {
    throw new HttpError(400, "행 수가 정해진 표에서는 행을 추가·삭제·정렬할 수 없습니다.", "rows_not_allowed");
  }
  for (const rowId of [...changes.rows.add, ...changes.rows.remove, ...changes.rows.order]) {
    if (!isValidRowId(schema, rowId)) throw invalid(`행 id가 올바르지 않습니다: ${rowId}`);
  }

  let teacherOnly: string | undefined;
  const cells = changes.cells.map((cell): CellChange => {
    if (!isValidRowId(schema, cell.rowId)) throw invalid(`행 id가 올바르지 않습니다: ${cell.rowId}`);
    const column = resolveWritableColumn(schema, cell.key, "student");
    if (!column.ok) {
      if (column.status === 403) {
        teacherOnly ??= column.message;
        return cell; // 다른 400이 더 있는지 끝까지 본 뒤에 403으로 답한다(형식이 먼저)
      }
      throw invalid(column.message);
    }
    const checked = validateCellValue(column.column, cell.value);
    if (!checked.ok) throw invalid(checked.message);
    return { ...cell, value: checked.value };
  });
  if (teacherOnly !== undefined) throw new HttpError(403, teacherOnly, "teacher_only_column");
  return { cells, rows: changes.rows };
}

const rowNumber = (id: string) => Number(id.slice(1));

/** 정규화된 변경을 현재 data_json에 적용한다. 값이 쓰인 행만 남기는 고정 행은 번호 순, 가변 행은 위 순서 규칙을 따른다. */
export function applyEntryChanges(schema: TemplateSchema, data: EntryData, changes: EntryChanges): { rows: { id: string; cells: Record<string, unknown> }[] } {
  const rows = new Map<string, Record<string, unknown>>((data.rows ?? []).map((r) => [r.id, { ...r.cells }]));
  for (const id of changes.rows.add) if (!rows.has(id)) rows.set(id, {});
  for (const { rowId, key, value } of changes.cells) {
    const cells = rows.get(rowId) ?? {};
    if (value === null) delete cells[key];
    else cells[key] = value;
    rows.set(rowId, cells);
  }
  for (const id of changes.rows.remove) rows.delete(id);

  let ids = [...rows.keys()];
  if (schema.rowMode === "fixed") {
    ids = ids.filter((id) => Object.keys(rows.get(id)!).length > 0).sort((a, b) => rowNumber(a) - rowNumber(b));
  } else if (changes.rows.order.length > 0) {
    const first = [...new Set(changes.rows.order)].filter((id) => rows.has(id));
    ids = [...first, ...ids.filter((id) => !first.includes(id))];
  }
  if (schema.rowMode === "growable" && ids.length > LIMITS.growableRows) {
    throw new HttpError(400, `행은 ${LIMITS.growableRows}개까지 쓸 수 있습니다.`, "too_many_rows");
  }
  return { rows: ids.map((id) => ({ id, cells: rows.get(id)! })) };
}
