// 시트 템플릿 schema_json·엔트리 JSON의 타입(ADR 0022 1절, ARCHITECTURE 3절). 순수 타입과 상수만 둔다.

export const COLUMN_TYPES = [
  "text",
  "long_text",
  "number",
  "date",
  "select",
  "checkbox",
  "image",
  "problem_ref",
] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const SHEET_MODES = ["assessment", "portfolio"] as const;
export type SheetMode = (typeof SHEET_MODES)[number];

export const ROW_MODES = ["fixed", "growable"] as const;
export type RowMode = (typeof ROW_MODES)[number];

/** 열 key 규칙(ADR 0022 1절). DB의 column_key CHECK와 같은 식이다. */
export const COLUMN_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** 행 id 규칙(ADR 0022 1절). DB의 row_id CHECK와 같은 식이다. */
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/** 이 모듈이 정한 상한(ADR에 없는 값은 여기가 기준). */
export const LIMITS = {
  /** DB CHECK `sheet_templates_schema_size`와 같다(jsonb 텍스트 바이트). */
  schemaBytes: 256 * 1024,
  /** hidden 열을 포함한 전체 열 수. */
  columns: 60,
  rowCount: 200,
  labelLength: 60,
  optionCount: 30,
  optionLength: 60,
  width: { min: 60, max: 600 },
  imageMaxCount: { min: 1, max: 10 },
  imageDefaultMaxCount: 1,
  sheetNameLength: 31,
  textLength: 500,
  longTextLength: 10_000,
  problemSummaryLength: 200,
} as const;

interface ColumnBase {
  key: string;
  label: string;
  /** 표시 너비(px). 없으면 화면 기본값. */
  width?: number;
  /** 학생 열에만. 제출 때만 검사한다(assessment). */
  required?: boolean;
  /** 교사만 쓰는 열. 값은 teacher_json에 둔다. */
  teacherOnly?: boolean;
  /** 삭제한 열(데이터 보존). 화면·제출 검사·쓰기에서 빠진다. */
  hidden?: boolean;
}

export interface TextColumn extends ColumnBase {
  type: "text";
}
export interface LongTextColumn extends ColumnBase {
  type: "long_text";
}
export interface NumberColumn extends ColumnBase {
  type: "number";
  min?: number;
  max?: number;
}
export interface DateColumn extends ColumnBase {
  type: "date";
}
export interface SelectColumn extends ColumnBase {
  type: "select";
  options: string[];
}
export interface CheckboxColumn extends ColumnBase {
  type: "checkbox";
}
export interface ImageColumn extends ColumnBase {
  type: "image";
  /** 한 셀의 최대 사진 수. 없으면 1. */
  maxCount?: number;
}
export interface ProblemRefColumn extends ColumnBase {
  type: "problem_ref";
}

export type SheetColumn =
  | TextColumn
  | LongTextColumn
  | NumberColumn
  | DateColumn
  | SelectColumn
  | CheckboxColumn
  | ImageColumn
  | ProblemRefColumn;

export interface SheetExport {
  /** 엑셀 시트 이름(31자 이하, `: \ / ? * [ ]` 불가). */
  sheetName?: string;
  includeTeacherColumns?: boolean;
}

export interface TemplateSchema {
  version: number;
  mode: SheetMode;
  layout: "rows";
  rowMode: RowMode;
  /** fixed에서만(그리고 필수). growable에는 없다. */
  rowCount?: number;
  columns: SheetColumn[];
  export?: SheetExport;
}

export interface SchemaIssue {
  /** 예: `columns[2].options`. 편집기가 칸을 찾는 데 쓴다. */
  path: string;
  code: string;
  /** 한국어. 라우트가 400 본문에 그대로 쓴다. */
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; issues: SchemaIssue[] };

/** `sheet_entries.data_json`(학생 입력). 값이 쓰인 행만 들어간다. */
export interface EntryData {
  rows?: { id: string; cells: Record<string, unknown> }[];
}
/** `sheet_entries.teacher_json`(teacherOnly 열 값). */
export interface TeacherData {
  cells?: Record<string, Record<string, unknown>>;
}
