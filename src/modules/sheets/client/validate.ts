// 템플릿이 바뀐 뒤 아직 서버가 확인하지 않은 변경 중 맞지 않게 된 셀을 가려 낸다(ADR 0022 사용자 결정 P).
// 서버와 같은 규칙(resolveWritableColumn·validateCellValue·isValidRowId)으로 다시 검사한다. 순수 함수.

import { isValidRowId, presetProblemId, resolveWritableColumn, validateCellValue } from "../cells";
import type { StudentTemplate } from "../templates";
import type { TemplateSchema } from "../types";
import type { DroppedValue, Revalidated } from "./autosave";
import { emptyChanges, type PendingChanges } from "./changes";

/** 떼어 낸 값의 글. 학생이 되찾아 복사할 수 있게 자르지 않는다(이슈 207). 사진·문항·확인란의 내부 값은 보이지 않는다. */
export function describeValue(value: unknown): string {
  if (Array.isArray(value)) return `사진 ${value.length}장`;
  if (typeof value === "boolean") return value ? "체크함" : "체크하지 않음";
  return typeof value === "object" ? "연습문제" : String(value);
}

/** 양식이 바뀌기 전에 화면이 알던 열 이름과 행 번호 */
export type Known = { labels: Record<string, string>; rowNumbers: Record<string, number> };

/**
 * 맞지 않는 셀(없어진 열·바뀐 규칙에 맞지 않는 값·없는 행)은 떼어 내 dropped로 돌려주고 나머지는 그대로 둔다. 지움(null)은 값이 아니므로 보이지 않고 조용히 뗀다.
 * 고정 행 템플릿에는 행 추가·삭제가 없으므로 행 연산은 버린다. 행 id가 맞지 않는 행의 추가·삭제와 그 셀도 뗀다.
 */
export function dropInvalidChanges(template: StudentTemplate, changes: PendingChanges, known?: Known): Revalidated {
  // 학생 응답의 템플릿은 hidden·teacherOnly 열이 빠져 있어, 이 열 목록에 없는 key는 쓸 수 없다(resolveWritableColumn이 unknown_column으로 판정).
  const schema = { version: template.version, mode: template.mode, layout: "rows", rowMode: template.rowMode, rowCount: template.rowCount ?? undefined, columns: template.columns } as TemplateSchema;
  const dropped: DroppedValue[] = [];
  const kept = emptyChanges();

  const rowOps = template.rowMode === "growable";
  kept.addRows = rowOps ? changes.addRows.filter((id) => isValidRowId(schema, id)) : [];
  kept.removeRows = rowOps ? changes.removeRows.filter((id) => isValidRowId(schema, id)) : [];

  for (const [rowId, cells] of Object.entries(changes.cells)) {
    const rowOk = isValidRowId(schema, rowId);
    for (const [key, value] of Object.entries(cells)) {
      const column = resolveWritableColumn(schema, key, "student");
      let reason: string | null = null;
      if (!rowOk) reason = "행이 없어졌습니다.";
      else if (!column.ok) reason = "열이 없어졌거나 학생이 쓸 수 없는 열입니다.";
      else if (presetProblemId(column.column, rowId) !== undefined) reason = "선생님이 정한 문항이라 바꿀 수 없습니다.";
      else {
        const checked = validateCellValue(column.column, value);
        if (!checked.ok) reason = checked.message;
        else {
          kept.cells[rowId] = { ...kept.cells[rowId], [key]: checked.value };
          continue;
        }
      }
      if (value === null) continue;
      const name = column.ok ? column.column.label : (known?.labels[key] ?? "없어진 열");
      const number = known?.rowNumbers[rowId];
      dropped.push({ rowId, key, label: number ? `${number}번째 행 ${name}` : name, text: describeValue(value), reason });
    }
  }
  return { changes: kept, dropped };
}
