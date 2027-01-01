// 학생 홈의 「지금 할 것」(ADR 0040 5절). 순수 함수: 입력은 listMyEntries의 결과다.
// 닫힌 수행평가는 listMyEntries가 이미 빼고, 마감(연장 반영)이 지났는지는 거기서 access 모듈이 판정한 duePassed만 본다(절대 규칙 3).

import { findMissingRequired, studentColumns } from "./cells";
import type { MyEntry } from "./entries";
import type { EntryData, TemplateSchema } from "./types";

export type HomeTodo = {
  id: string;
  title: string;
  /** 한 번이라도 저장했는가 */
  started: boolean;
  dueAt: string | null;
  duePassed: boolean;
  /** 고정 행 표에서 필수 칸을 모두 채운 행 수. 셀 것이 없으면 null */
  progress: { done: number; total: number } | null;
};

function progressOf({ template, entry }: MyEntry): HomeTodo["progress"] {
  const schema = template as unknown as TemplateSchema; // 학생 템플릿은 숨긴 열·교사 열을 뺀 스키마다
  if (schema.rowMode !== "fixed" || !studentColumns(schema).some((c) => c.required)) return null;
  const total = schema.rowCount ?? 0;
  const unfilled = new Set(findMissingRequired(schema, entry.data as unknown as EntryData).map((m) => m.rowId));
  return { done: total - unfilled.size, total };
}

/** 열려 있고 아직 제출하지 않은 수행평가. 마감이 이른 순서이고 마감 없는 것은 뒤(같으면 원래 순서). */
export function homeTodos(entries: MyEntry[]): HomeTodo[] {
  return entries
    .filter((e) => e.template.mode === "assessment" && (e.entry.status === "empty" || e.entry.status === "draft") && !e.duePassed)
    .sort((a, b) => (a.dueAt === b.dueAt ? 0 : a.dueAt === null ? 1 : b.dueAt === null ? -1 : a.dueAt.localeCompare(b.dueAt)))
    .map((e) => ({ id: e.template.id, title: e.template.title, started: e.entry.status === "draft", dueAt: e.dueAt, duePassed: e.duePassed, progress: progressOf(e) }));
}
