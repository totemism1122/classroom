// 쓰기 칸에 여는 행(ADR 0040 7절). 순수 함수.

import type { RowData } from "@/modules/sheets/client/changes";
import { findMissingRequired } from "@/modules/sheets/cells";
import type { StudentTemplate } from "@/modules/sheets/templates";
import type { EntryData, TemplateSchema } from "@/modules/sheets/types";

/** 처음 여는 행: 필수 칸이 빈 첫 행, 없으면 첫 행. */
export function defaultRowId(template: StudentTemplate, rows: RowData[]): string | null {
  const schema = template as unknown as TemplateSchema; // 학생 템플릿은 숨긴 열·교사 열을 뺀 스키마다
  const unfilled = new Set(findMissingRequired(schema, { rows } as unknown as EntryData).map((m) => m.rowId));
  return (rows.find((r) => unfilled.has(r.id)) ?? rows[0])?.id ?? null;
}

/** 열려 있던 행이 없어졌으면 같은 자리의 행(끝을 넘으면 마지막 행)을 연다. */
export function keptRowId(ids: string[], openId: string, index: number): string | null {
  return ids.includes(openId) ? openId : (ids[Math.min(index, ids.length - 1)] ?? null);
}
