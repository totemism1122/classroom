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
/** 고정 행의 행 id(`r1`…). 가변 행의 id(uuid)와 달리 서버가 만든다. */
export const FIXED_ROW_ID_PATTERN = /^r[1-9][0-9]{0,2}$/;
/** 문항 id(uuid). 지정은 소문자로 정규화해 저장한다. */
export const PROBLEM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 행 id 규칙(ADR 0022 1절). DB의 row_id CHECK와 같은 식이다. */
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/** 이 모듈이 정한 상한(ADR에 없는 값은 여기가 기준). */
export const LIMITS = {
  /** DB CHECK `sheet_templates_schema_size`와 같다(jsonb 텍스트 바이트). */
  schemaBytes: 256 * 1024,
  /** hidden 열을 포함한 전체 열 수. */
  columns: 60,
  rowCount: 200,
  /** 엔트리 총점(`sheet_entries.score`, numeric(7,2))의 상한. 소수 둘째 자리까지. */
  scoreMax: 99999.99,
  /** 셀 메모 본문 상한(DB CHECK `cell_notes_body_length`와 같다). */
  noteLength: 2000,
  /** 가변 행 엔트리의 행 수 상한(사용자 결정 N). 고정 행은 rowCount 상한이 있다. */
  growableRows: 500,
  /** 엔트리 data_json의 상한(jsonb 텍스트 바이트). */
  entryDataBytes: 1024 * 1024,
  labelLength: 60,
  optionCount: 30,
  optionLength: 60,
  width: { min: 60, max: 600 },
  imageMaxCount: { min: 1, max: 10 },
  imageDefaultMaxCount: 1,
  sheetNameLength: 31,
  /** 제출 확인창의 교사 문구(ADR 0036). */
  submitMessageLength: 200,
  /** 확인창은 긴 글을 자르므로(Chromium 24줄) 고정 안내가 밀리지 않게 줄 수도 막는다. */
  submitMessageLines: 5,
  /** xlsx 내보내기의 출력 셀(행×열) 상한(이슈 112). 넘으면 만들기 전에 413. */
  exportCells: 200_000,
  textLength: 500,
  longTextLength: 10_000,
  /** number min/max와 number 셀 값의 절대값 상한. 지수 표기·정밀도 문제와 jsonb 크기 폭주를 막는다. */
  numberAbs: 1e15,
  /** schema.version 상한(DB `version` 열이 int4). */
  version: 2_147_483_647,
  /** date 셀의 연도 범위. */
  dateYear: { min: 1900, max: 2100 },
} as const;
// 길이 상한은 모두 UTF-16 코드 유닛 수(JS `string.length`) 기준이다.

/** 학생이 고른 연습문제 참조. summary는 서버(이슈 110)가 문항에서 만들어 채운다. 학생 입력의 summary는 받지 않는다. */
export interface ProblemRefValue {
  id: string;
  summary?: string;
}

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
  /** 고정 행 수행평가에서 행마다 미리 지정한 문항(행 id r1… → 문항 uuid 소문자, 사용자 결정 T). 학생은 지정 칸을 바꿀 수 없다. */
  presets?: Record<string, string>;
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
  /** 제출 확인창 맨 위에 보일 교사 문구(ADR 0036). 수행평가에만, 없으면 고정 안내만 보인다. */
  submitMessage?: string;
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

/** 지정 문항을 행 번호 순의 [행 id, 문항 id] 목록으로(비교·복사·화면이 같은 순서를 쓴다). */
export const presetEntries = (presets: Record<string, string>): [string, string][] =>
  Object.entries(presets).sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)));
