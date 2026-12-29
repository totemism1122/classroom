// 학생 그리드의 '아직 서버가 확인하지 않은 자기 변경'(ADR 0022 3절). 순수 함수: DOM·네트워크·저장소 없음.
// 셀은 마지막에 쓴 값이 이기고(null은 지움), 행 연산은 멱등이다. 서버 적용 순서는 rows.add → cells → rows.remove다(entry-changes.ts).
// 보내기 전에 서버가 받지 않은 변경만 합칠 수 있다(409·네트워크 실패 뒤 다시 보낼 때): 합치는 쪽의 add와 remove는 서로 상쇄한다.

export type RowData = { id: string; cells: Record<string, unknown> };

export type PendingChanges = {
  /** rowId → key → 값(null은 지움) */
  cells: Record<string, Record<string, unknown>>;
  addRows: string[];
  removeRows: string[];
};

/** PATCH·첫 저장의 요청 본문(entry-changes.ts의 parseEntryChanges가 받는 모양). */
export type ChangeBody = {
  cells: { rowId: string; key: string; value: unknown }[];
  rows?: { add?: { id: string }[]; remove?: string[] };
};

export const emptyChanges = (): PendingChanges => ({ cells: {}, addRows: [], removeRows: [] });

export const isEmptyChanges = (p: PendingChanges): boolean =>
  p.addRows.length === 0 && p.removeRows.length === 0 && Object.keys(p.cells).length === 0;

/** 바뀐 셀 수(상태 표시용). */
export const countChanges = (p: PendingChanges): number =>
  Object.values(p.cells).reduce((n, row) => n + Object.keys(row).length, 0) + p.addRows.length + p.removeRows.length;

const copy = (p: PendingChanges): PendingChanges => ({
  cells: Object.fromEntries(Object.entries(p.cells).map(([id, row]) => [id, { ...row }])),
  addRows: [...p.addRows],
  removeRows: [...p.removeRows],
});

export function setCell(p: PendingChanges, rowId: string, key: string, value: unknown): PendingChanges {
  const next = copy(p);
  next.cells[rowId] = { ...next.cells[rowId], [key]: value };
  return next;
}

export function addRow(p: PendingChanges, rowId: string): PendingChanges {
  if (p.addRows.includes(rowId)) return p;
  const next = copy(p);
  next.removeRows = next.removeRows.filter((id) => id !== rowId);
  next.addRows.push(rowId);
  return next;
}

/**
 * 행을 지운다. 이 변경 묶음에서 막 만든 행(아직 서버에 보낸 적 없는 add)이면 add와 상쇄하고 서버에는 아무것도 보내지 않는다.
 * 보내는 중인 묶음에서 만든 행이면 remove가 남아 서버가 add 뒤에 지운다(없는 id의 삭제는 서버가 건너뛴다).
 */
export function removeRow(p: PendingChanges, rowId: string): PendingChanges {
  const next = copy(p);
  delete next.cells[rowId];
  if (next.addRows.includes(rowId)) next.addRows = next.addRows.filter((id) => id !== rowId);
  else if (!next.removeRows.includes(rowId)) next.removeRows.push(rowId);
  return next;
}

/** a를 먼저, b를 나중에 쓴 것과 같은 묶음. 둘 다 서버에 반영되지 않았을 때만 쓴다(409·실패 뒤 재전송). */
export function mergeChanges(a: PendingChanges, b: PendingChanges): PendingChanges {
  const next = copy(a);
  for (const [rowId, row] of Object.entries(b.cells)) next.cells[rowId] = { ...next.cells[rowId], ...row };
  for (const id of b.addRows) {
    next.removeRows = next.removeRows.filter((r) => r !== id);
    if (!next.addRows.includes(id)) next.addRows.push(id);
  }
  for (const id of b.removeRows) {
    delete next.cells[id];
    if (next.addRows.includes(id)) next.addRows = next.addRows.filter((r) => r !== id); // 서버가 본 적 없는 행: 만들지도 지우지도 않는다
    else if (!next.removeRows.includes(id)) next.removeRows.push(id);
  }
  return next;
}

export function toBody(p: PendingChanges): ChangeBody {
  const cells = Object.entries(p.cells).flatMap(([rowId, row]) => Object.entries(row).map(([key, value]) => ({ rowId, key, value })));
  const rows: NonNullable<ChangeBody["rows"]> = {};
  if (p.addRows.length > 0) rows.add = p.addRows.map((id) => ({ id }));
  if (p.removeRows.length > 0) rows.remove = [...p.removeRows];
  return Object.keys(rows).length > 0 ? { cells, rows } : { cells };
}

/** 서버가 확인한 행 위에 변경을 올린 화면용 행들(서버와 같은 규칙: 없는 행은 만들고 null은 지운다, 제거된 행은 뺀다). */
export function applyChanges(rows: RowData[], p: PendingChanges): RowData[] {
  const map = new Map(rows.map((r) => [r.id, { id: r.id, cells: { ...r.cells } }]));
  for (const id of p.addRows) if (!map.has(id)) map.set(id, { id, cells: {} });
  for (const [rowId, row] of Object.entries(p.cells)) {
    const target = map.get(rowId) ?? { id: rowId, cells: {} };
    for (const [key, value] of Object.entries(row)) {
      if (value === null) delete target.cells[key];
      else target.cells[key] = value;
    }
    map.set(rowId, target);
  }
  for (const id of p.removeRows) map.delete(id);
  return [...map.values()];
}

/** 값이 하나라도 다르면 false: 배열은 순서까지, 객체는 키까지 본다. 빈 글·빈 배열은 없는 값과 다르다. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** 칸마다 보냈지만 답을 받지 못한 값(rowId → key). 서버에 반영됐을 수 있다. */
export type SentValues = Record<string, Record<string, unknown[]>>;

/**
 * 칸마다 기억하는 수. 넘으면 첫 값(끊기는 순간 서버에 들어갔을 가능성이 가장 크다)은 남기고 가운데를 잊는다:
 * 잊은 값이 서버에 있으면 남이 바꾼 것으로 보고 묻는다.
 */
export const MAX_SENT = 10;

export function addSent(sent: SentValues, changes: PendingChanges): SentValues {
  const next = { ...sent };
  for (const [rowId, row] of Object.entries(changes.cells))
    for (const [key, value] of Object.entries(row)) {
      const before = next[rowId]?.[key] ?? [];
      if (before.length > 0 && sameCell(before[0], value)) continue; // 첫 자리는 옮기지 않는다
      const all = [...before.filter((v) => !sameCell(v, value)), value];
      next[rowId] = { ...next[rowId], [key]: all.length > MAX_SENT ? [all[0], ...all.slice(1 - MAX_SENT)] : all };
    }
  return next;
}

/** 셀 값이 같은가. 문항 칸은 보낸 값 `{id}`에 서버가 요약 등을 덧붙여 돌려주므로 id만 본다. */
export function sameCell(a: unknown, b: unknown): boolean {
  const id = (v: unknown) => (typeof v === "object" && v !== null && "id" in v ? v.id : v);
  return sameValue(id(a), id(b));
}

/** 이 변경을 올려도 서버가 확인한 행들이 그대로인가(이미 반영된 내용). 참이면 버려도 잃는 것이 없다. */
export const changesNothing = (rows: RowData[], p: PendingChanges): boolean => sameValue(applyChanges(rows, p), rows);

/** 대기 변경의 problem_ref 셀 값 `{id}` 중 서버가 거부한 문항을 가리키는 것만 뗀다(그 셀의 변경만 사라지고 서버의 기존 값은 그대로다). 뗀 셀 목록을 함께 돌려준다. */
export function removeProblemRefs(p: PendingChanges, ids: string[]): { changes: PendingChanges; affected: { rowId: string; key: string }[] } {
  const bad = new Set(ids.map((id) => id.toLowerCase()));
  const next = copy(p);
  const affected: { rowId: string; key: string }[] = [];
  for (const [rowId, row] of Object.entries(next.cells)) {
    for (const [key, value] of Object.entries(row)) {
      const id = typeof value === "object" && value !== null ? (value as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || !bad.has(id.toLowerCase())) continue;
      delete row[key];
      affected.push({ rowId, key });
    }
    if (Object.keys(row).length === 0) delete next.cells[rowId];
  }
  return { changes: next, affected };
}

export type DroppedPhoto = { rowId: string; key: string; count: number };

/**
 * 대기 변경의 image 셀 값에서 서버가 거부한 첨부 id만 뺀다(남은 id는 그대로, 비면 셀을 지운다). 글자 같은 다른 변경은 건드리지 않는다.
 * 뺀 셀 목록을 함께 돌려준다(없으면 이 id들은 대기 변경에 없는 것이다).
 */
export function removeAttachmentIds(p: PendingChanges, ids: string[]): { changes: PendingChanges; affected: DroppedPhoto[] } {
  const bad = new Set(ids);
  const next = copy(p);
  const affected: DroppedPhoto[] = [];
  for (const [rowId, row] of Object.entries(next.cells)) {
    for (const [key, value] of Object.entries(row)) {
      if (!Array.isArray(value)) continue;
      const rest = value.filter((v) => !(typeof v === "string" && bad.has(v)));
      if (rest.length === value.length) continue;
      row[key] = rest.length > 0 ? rest : null;
      affected.push({ rowId, key, count: value.length - rest.length });
    }
  }
  return { changes: next, affected };
}
