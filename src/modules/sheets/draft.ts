// 템플릿 편집기의 편집 상태(문자열 입력)와 문서(TemplateSchema) 사이의 변환·검사. 순수 함수라 브라우저와 시험에서 같이 쓴다.
// 서버가 최종 판정(parseTemplateSchema·mergeTemplateSchema)을 하고, 편집기는 같은 함수를 먼저 돌려 오류를 해당 열 옆에 바로 보여 준다.
// 숨긴(hidden) 열은 편집 대상이 아니라 보내지 않는다: 서버가 병합 때 되살려 남긴다(ADR 0022 열 key 규칙).

import { mergeTemplateSchema, parseTemplateSchema } from "./schema";
import { presetEntries, type ColumnType, type RowMode, type SchemaIssue, type SheetColumn, type SheetMode, type TemplateSchema } from "./types";

export interface ColumnDraft {
  key: string;
  label: string;
  type: ColumnType;
  width: string;
  required: boolean;
  teacherOnly: boolean;
  /** select의 선택지: 한 줄에 하나 */
  options: string;
  min: string;
  max: string;
  maxCount: string;
  /** problem_ref 열의 행별 지정 문항(행 id → 문항 id, 사용자 결정 T) */
  presets: Record<string, string>;
  /** 저장된 문서에 있던 열(key·유형·교사 전용 여부를 학생 기록과 맞춰야 한다) */
  saved: boolean;
}

export interface EditorState {
  title: string;
  mode: SheetMode;
  rowMode: RowMode;
  rowCount: string;
  /** 제출 확인창의 교사 문구(ADR 0036) */
  submitMessage: string;
  columns: ColumnDraft[];
}

const text = (n: number | undefined) => (n === undefined ? "" : String(n));

function toColumnDraft(c: SheetColumn): ColumnDraft {
  return {
    key: c.key,
    label: c.label,
    type: c.type,
    width: text(c.width),
    required: c.required === true,
    teacherOnly: c.teacherOnly === true,
    options: c.type === "select" ? c.options.join("\n") : "",
    min: c.type === "number" ? text(c.min) : "",
    max: c.type === "number" ? text(c.max) : "",
    maxCount: c.type === "image" ? text(c.maxCount) : "",
    presets: c.type === "problem_ref" ? { ...c.presets } : {},
    saved: true,
  };
}

/** 저장된 문서에서 편집 상태를 만든다(숨긴 열은 뺀다). */
export function toEditorState(title: string, schema: TemplateSchema): EditorState {
  return {
    title,
    mode: schema.mode,
    rowMode: schema.rowMode,
    rowCount: text(schema.rowCount),
    submitMessage: schema.submitMessage ?? "",
    columns: schema.columns.filter((c) => !c.hidden).map(toColumnDraft),
  };
}

/**
 * 새 열의 초안. key는 `c` + 짧은 무작위 문자열(열 key 규칙 안)이고 숨긴 열까지 포함한 모든 key와 겹치지 않는다(key는 한 번 정하면 못 바꾼다, 라벨은 언제든 바꾼다).
 * 순번(c1, c2…)이 아닌 이유: 오래된 화면이 다른 탭에서 지운(숨겨진) 열과 같은 key를 만들어 '복원'으로 오인되는 일을 줄인다(서버의 template_stale이 주된 방어).
 */
export function newColumnDraft(usedKeys: Iterable<string>, random: () => number = Math.random): ColumnDraft {
  const used = new Set(usedKeys);
  let key: string;
  do key = `c${Math.floor(random() * 36 ** 6).toString(36).padStart(6, "0")}`;
  while (used.has(key));
  return { key, label: "", type: "text", width: "", required: false, teacherOnly: false, options: "", min: "", max: "", maxCount: "", presets: {}, saved: false };
}

/** 문서에 있는 모든 열의 key(숨긴 열 포함). */
export const schemaKeys = (schema: TemplateSchema): string[] => schema.columns.map((c) => c.key);

const number = (s: string): number | undefined => (s.trim() === "" ? undefined : Number(s));

/** 행별 지정 문항을 쓸 수 있는 표인가: 행 수가 정해진 수행평가(사용자 결정 T). */
export const presetsAllowed = (state: Pick<EditorState, "mode" | "rowMode">): boolean => state.mode === "assessment" && state.rowMode === "fixed";

/** 행 수 문자열이 가리키는 정수(1 이상), 아니면 null. */
export function presetRowCount(rowCount: string): number | null {
  const n = Number(rowCount);
  return rowCount.trim() !== "" && Number.isInteger(n) && n >= 1 ? n : null;
}

function toColumn(d: ColumnDraft, state: Pick<EditorState, "mode" | "rowMode" | "rowCount">): Record<string, unknown> {
  const mode = state.mode;
  const out: Record<string, unknown> = { key: d.key, label: d.label, type: d.type };
  const width = number(d.width);
  if (width !== undefined) out.width = width;
  // 교사 전용 열은 필수가 없고 포트폴리오는 제출이 없어 필수가 없다(화면에서 체크를 끈다). 문서에는 실어 보내지 않는다.
  if (d.required && !d.teacherOnly && mode !== "portfolio") out.required = true;
  if (d.teacherOnly) out.teacherOnly = true;
  if (d.type === "select") out.options = d.options.split("\n").map((o) => o.trim()).filter((o) => o !== "");
  if (d.type === "number") {
    const [min, max] = [number(d.min), number(d.max)];
    if (min !== undefined) out.min = min;
    if (max !== undefined) out.max = max;
  }
  if (d.type === "image") {
    const maxCount = number(d.maxCount);
    if (maxCount !== undefined) out.maxCount = maxCount;
  }
  if (d.type === "problem_ref" && presetsAllowed(state)) {
    // 행 수를 줄이면 없어진 행의 지정은 문서에서 뺀다(편집기는 있는 행만 보인다).
    const rows = presetRowCount(state.rowCount);
    const kept = Object.entries(d.presets).filter(([rowId]) => rows !== null && Number(rowId.slice(1)) <= rows);
    if (kept.length > 0) out.presets = Object.fromEntries(kept);
  }
  return out;
}

/** 편집 상태로 보낼 문서(검증 전). version은 저장된 값을 싣는다(서버가 이전 + 1로 정한다). export 설정은 저장된 것을 그대로 둔다. */
export function buildSchema(state: EditorState, saved: TemplateSchema): Record<string, unknown> {
  return {
    version: saved.version,
    mode: state.mode,
    layout: "rows",
    rowMode: state.rowMode,
    ...(state.rowMode === "fixed" ? { rowCount: number(state.rowCount) ?? null } : {}),
    columns: state.columns.map((d) => toColumn(d, state)),
    ...(saved.export ? { export: saved.export } : {}),
    ...(state.mode === "assessment" && state.submitMessage.trim() !== "" ? { submitMessage: state.submitMessage } : {}),
  };
}

/** 저장 전 검사: 문서 검증(parse) → 저장된 문서와의 병합 규칙(결정 E·F·H). 오류 path의 열 인덱스는 state.columns 순서다. */
export function checkEditorState(state: EditorState, saved: TemplateSchema, hasEntries: boolean): SchemaIssue[] {
  const parsed = parseTemplateSchema(buildSchema(state, saved));
  if (!parsed.ok) return parsed.issues;
  const merged = mergeTemplateSchema(saved, parsed.value, { hasEntries });
  return merged.ok ? [] : merged.issues;
}

const COLUMN_PATH = /^columns\[(\d+)\](?:\.(.+))?$/;

/**
 * 오류를 열별(인덱스 → 메시지들)과 열 밖(표 전체) 오류로 가른다. 화면에 열 카드가 없는 인덱스(`columnCount` 이상: 서버가 병합 때 뒤에 붙이는 숨긴 열)의 오류는
 * 보이지 않게 묻히지 않도록 표 전체 오류로 돌린다.
 */
export function groupIssues(issues: SchemaIssue[], columnCount = Infinity): { byColumn: Map<number, string[]>; general: string[] } {
  const byColumn = new Map<number, string[]>();
  const general: string[] = [];
  for (const issue of issues) {
    const m = COLUMN_PATH.exec(issue.path);
    if (!m || Number(m[1]) >= columnCount) {
      general.push(issue.message);
      continue;
    }
    const index = Number(m[1]);
    byColumn.set(index, [...(byColumn.get(index) ?? []), issue.message]);
  }
  return { byColumn, general };
}

/**
 * 저장하면 문서에서 빠질 지정 문항 수와 이유(행 수를 줄였거나 종류·행 방식을 바꿔 지정을 쓸 수 없게 된 경우). 엔트리가 없을 때만 의미가 있다(있으면 오류로 막힌다).
 * 없으면 null.
 */
export function presetsLoss(state: EditorState): { count: number; message: string } | null {
  const refs = state.columns.filter((c) => c.type === "problem_ref").flatMap((c) => presetEntries(c.presets).map(([rowId]) => Number(rowId.slice(1))));
  if (refs.length === 0) return null;
  if (!presetsAllowed(state)) return { count: refs.length, message: `행 방식·종류를 바꾸면 지정 문항 ${refs.length}개는 저장할 때 사라집니다.` };
  const rows = presetRowCount(state.rowCount);
  const lost = refs.filter((n) => rows === null || n > rows);
  return lost.length > 0 && rows !== null ? { count: lost.length, message: `${rows}행 이후의 지정 문항 ${lost.length}개는 저장하면 사라집니다.` } : null;
}

/** 저장할 것이 있는가(저장된 문서·제목과 편집 상태가 같은지). 새 열 여부(saved)는 내용이 아니라 비교에서 뺀다. */
export function isDirty(state: EditorState, title: string, saved: TemplateSchema): boolean {
  const sameSaved = (s: EditorState): EditorState => ({ ...s, columns: s.columns.map((c) => ({ ...c, saved: true })) });
  return JSON.stringify(sameSaved(state)) !== JSON.stringify(sameSaved(toEditorState(title, saved)));
}
