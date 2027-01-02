// 학생이 지운 행의 교사 편집(이슈 366): 서버가 아는 행(고정 행, 지금의 행, 삭제됐지만 교사 값·메모가 남은 removedRows)이 아니면 저장할 곳이 없다. 순수 함수.

import { fixedRowIds } from "./cells";
import type { TeacherEntry } from "./teacher-entries";
import type { TemplateSchema } from "./types";

export function strandedEdits<E extends { rowId: string }>(schema: TemplateSchema, entry: { data: TeacherEntry["data"]; removedRows: string[] }, edits: Iterable<E>): E[] {
  const known = new Set([...(fixedRowIds(schema) ?? entry.data.rows.map((r) => r.id)), ...entry.removedRows]);
  return [...edits].filter((edit) => !known.has(edit.rowId));
}
