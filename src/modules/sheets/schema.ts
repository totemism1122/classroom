// 시트 템플릿 schema_json의 검증과 수정 병합(ADR 0022 1절, ARCHITECTURE 3절). 순수 함수: DB·HTTP 없음.
// 라우트는 parseTemplateSchema의 issues를 400 본문에 그대로 쓴다(메시지는 한국어, "어느 열의 무엇이 틀렸는지").
// 셀 값 검증과 엔트리 도움 함수는 cells.ts.

import { isObservationSheet } from "./cells";
import { UNSAFE_CHAR_MESSAGE, hasUnsafeChar } from "./text";
import {
  COLUMN_KEY_PATTERN,
  COLUMN_TYPES,
  FIXED_ROW_ID_PATTERN,
  LIMITS,
  PROBLEM_ID_PATTERN,
  ROW_MODES,
  presetEntries,
  SHEET_MODES,
  type ColumnType,
  type Result,
  type SchemaIssue,
  type SheetColumn,
  type TemplateSchema,
} from "./types";

const TOP_KEYS = ["version", "mode", "layout", "rowMode", "rowCount", "columns", "export", "submitMessage"];
const COMMON_KEYS = ["key", "label", "type", "width", "required", "teacherOnly", "hidden"];
const TYPE_KEYS: Record<ColumnType, string[]> = {
  text: [],
  long_text: [],
  number: ["min", "max"],
  date: [],
  select: ["options"],
  checkbox: [],
  image: ["maxCount"],
  problem_ref: ["presets"],
};
const EXPORT_KEYS = ["sheetName", "includeTeacherColumns"];
// 엑셀 시트 이름에 못 쓰는 문자와 예약어.
const SHEET_NAME_FORBIDDEN = /[:\\/?*[\]]/;

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/**
 * jsonb를 텍스트로 낼 때의 바이트 수(DB `octet_length(schema_json::text)`와 같게).
 * jsonb는 `:`와 `,` 뒤에 공백을 넣어 JSON.stringify보다 길다.
 */
export function jsonbTextBytes(value: unknown): number {
  const text = (v: unknown): string => {
    if (typeof v === "number") return numericText(v);
    if (Array.isArray(v)) return `[${v.map(text).join(", ")}]`;
    if (isObject(v)) {
      return `{${Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => `${JSON.stringify(k)}: ${text(x)}`)
        .join(", ")}}`;
    }
    return JSON.stringify(v);
  };
  return new TextEncoder().encode(text(value)).length;
}

/** jsonb numeric의 텍스트: 지수 없이 풀어 쓴다(1e21 → 1000000000000000000000, 1e-7 → 0.0000001). */
function numericText(n: number): string {
  const s = JSON.stringify(n);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = "", e] = m;
  const digits = int + frac;
  const exp = Number(e);
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  const point = 1 + exp;
  return digits.length <= point ? sign + digits + "0".repeat(point - digits.length) : `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** 열을 사람이 알아보는 이름: `열 "라벨"(key)`. 라벨·key가 쓸 만하지 않으면 순번. */
function columnName(raw: unknown, index: number): string {
  if (isObject(raw)) {
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    const key = typeof raw.key === "string" && COLUMN_KEY_PATTERN.test(raw.key) ? raw.key : "";
    if (label && key) return `열 "${label}"(${key})`;
    if (label) return `열 "${label}"`;
    if (key) return `열 ${key}`;
  }
  return `${index + 1}번째 열`;
}

/** 입력 JSON을 검증해 정규화한 스키마(라벨·옵션을 다듬음)를 돌려준다. 오류는 모아서 한꺼번에 돌려준다. */
export function parseTemplateSchema(input: unknown): Result<TemplateSchema> {
  const issues: SchemaIssue[] = [];
  const add = (path: string, code: string, message: string) => issues.push({ path, code, message });

  if (!isObject(input)) {
    return { ok: false, issues: [{ path: "", code: "not_object", message: "시트 구성은 객체여야 합니다." }] };
  }
  for (const k of Object.keys(input)) {
    if (!TOP_KEYS.includes(k)) add(k, "unknown_key", `알 수 없는 항목 "${k}"입니다.`);
  }

  const version = input.version;
  // 새 템플릿의 version은 생성 경로(이슈 106)가 1로 강제한다. 클라이언트가 보낸 값을 믿지 않는다.
  if (!isInt(version) || version < 1 || version > LIMITS.version) {
    add("version", "invalid_version", `version은 1~${LIMITS.version}의 정수여야 합니다.`);
  }

  const mode = input.mode;
  const modeOk = (SHEET_MODES as readonly unknown[]).includes(mode);
  if (!modeOk) add("mode", "invalid_mode", 'mode는 "assessment"(수행평가) 또는 "portfolio"(포트폴리오)여야 합니다.');

  if (input.layout !== "rows") add("layout", "invalid_layout", 'layout은 "rows"만 쓸 수 있습니다.');

  const rowMode = input.rowMode;
  const rowModeOk = (ROW_MODES as readonly unknown[]).includes(rowMode);
  if (!rowModeOk) add("rowMode", "invalid_row_mode", 'rowMode는 "fixed"(고정 행) 또는 "growable"(가변 행)이어야 합니다.');

  if (rowModeOk && rowMode === "fixed") {
    const rc = input.rowCount;
    if (!isInt(rc) || rc < 1 || rc > LIMITS.rowCount) {
      add("rowCount", "invalid_row_count", `고정 행에서는 rowCount(행 수)가 1~${LIMITS.rowCount}의 정수여야 합니다.`);
    }
  } else if (rowModeOk && input.rowCount !== undefined) {
    add("rowCount", "row_count_not_allowed", "가변 행에서는 rowCount를 쓸 수 없습니다.");
  }
  if (modeOk && mode === "portfolio" && rowModeOk && rowMode !== "growable") {
    add("rowMode", "portfolio_needs_growable", "포트폴리오는 학생이 행을 계속 늘려 쓰므로 rowMode를 가변 행(growable)으로 해야 합니다.");
  }

  const columns: SheetColumn[] = [];
  const rawColumns = input.columns;
  if (!Array.isArray(rawColumns) || rawColumns.length < 1) {
    add("columns", "invalid_columns", "열이 1개 이상 있어야 합니다.");
  } else if (rawColumns.length > LIMITS.columns) {
    add("columns", "too_many_columns", `열은 숨긴 열을 포함해 ${LIMITS.columns}개까지 둘 수 있습니다.`);
  } else {
    const seen = new Map<string, string>();
    rawColumns.forEach((raw, i) => {
      const col = parseColumn(raw, i, { mode, rowMode, rowCount: input.rowCount }, seen, add);
      if (col) columns.push(col);
    });
    if (columns.length === rawColumns.length && !columns.some((c) => !c.hidden)) {
      // 교사 전용 열만 있는 템플릿(관찰기록 표, 사용자 결정 H)은 허용한다. 보이는 열은 있어야 한다.
      add("columns", "no_visible_column", "숨기지 않은 열이 1개 이상 있어야 합니다.");
    }
    // 관찰기록 표(학생 열 0개): 학생에게 보이지 않고 교사가 고정 행에만 기록한다(사용자 결정 H).
    if (
      columns.length === rawColumns.length &&
      !columns.some((c) => !c.hidden && !c.teacherOnly) &&
      modeOk && rowModeOk && (mode !== "assessment" || rowMode !== "fixed")
    ) {
      add("columns", "observation_sheet_constraints", "관찰기록 표(교사 전용 열만 있는 표)는 수행평가·고정 행으로만 만들 수 있습니다.");
    }
  }

  const exp = parseExport(input.export, add);
  const submitMessage = parseSubmitMessage(input.submitMessage, mode, add);

  if (issues.length > 0) return { ok: false, issues };

  const schema: TemplateSchema = {
    version: version as number,
    mode: mode as TemplateSchema["mode"],
    layout: "rows",
    rowMode: rowMode as TemplateSchema["rowMode"],
    ...(rowMode === "fixed" ? { rowCount: input.rowCount as number } : {}),
    columns,
    ...(exp ? { export: exp } : {}),
    ...(submitMessage ? { submitMessage } : {}),
  };
  if (jsonbTextBytes(schema) > LIMITS.schemaBytes) {
    return {
      ok: false,
      issues: [{ path: "", code: "schema_too_large", message: "시트 구성이 너무 큽니다(256KB 이하). 열이나 선택지를 줄여 주세요." }],
    };
  }
  return { ok: true, value: schema };
}

/** 열 검사가 알아야 하는 표 전체의 값(검증 전의 원본 그대로). */
type TableContext = { mode: unknown; rowMode: unknown; rowCount: unknown };

function parseColumn(
  raw: unknown,
  index: number,
  { mode, rowMode, rowCount }: TableContext,
  seen: Map<string, string>,
  add: (path: string, code: string, message: string) => void,
): SheetColumn | null {
  const p = `columns[${index}]`;
  const name = columnName(raw, index);
  if (!isObject(raw)) {
    add(p, "invalid_column", `${name}이 객체가 아닙니다.`);
    return null;
  }
  let ok = true;
  const bad = (field: string, code: string, message: string) => {
    ok = false;
    add(`${p}.${field}`, code, `${name}: ${message}`);
  };

  // type을 먼저 정해야 유형별 허용 키를 알 수 있다.
  const type = raw.type;
  let typed: ColumnType | null = null;
  if (type === "formula") {
    bad("type", "formula_unsupported", "계산식(formula) 열은 2학기에 지원됩니다. 지금은 쓸 수 없습니다.");
  } else if ((COLUMN_TYPES as readonly unknown[]).includes(type)) {
    typed = type as ColumnType;
  } else {
    bad("type", "invalid_type", `유형 "${String(type)}"은 쓸 수 없습니다(${COLUMN_TYPES.join("·")}).`);
  }
  // 유형이 틀렸으면 유형별 항목을 따질 수 없으므로(오류가 겹쳐 시끄럽다) 항목 검사는 건너뛴다.
  if (typed) {
    const allowed = [...COMMON_KEYS, ...TYPE_KEYS[typed]];
    for (const k of Object.keys(raw)) {
      if (!allowed.includes(k)) bad(k, "unknown_key", `${typed} 유형에는 "${k}" 항목이 없습니다.`);
    }
  }

  const key = raw.key;
  if (typeof key !== "string" || !COLUMN_KEY_PATTERN.test(key)) {
    bad("key", "invalid_key", "key는 영문자로 시작하고 영문·숫자·밑줄만 쓴 40자 이하여야 합니다.");
  } else if (seen.has(key)) {
    bad("key", "duplicate_key", `key "${key}"가 열 "${seen.get(key)}"과(와) 겹칩니다.`);
  } else {
    seen.set(key, typeof raw.label === "string" ? raw.label.trim() : key);
  }

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label) bad("label", "invalid_label", "라벨(이름)이 비어 있습니다.");
  else if (hasUnsafeChar(label)) bad("label", "unsafe_text", UNSAFE_CHAR_MESSAGE);
  else if (label.length > LIMITS.labelLength) bad("label", "invalid_label", `라벨은 ${LIMITS.labelLength}자 이하여야 합니다.`);

  const { width } = raw;
  if (width !== undefined && (!isInt(width) || width < LIMITS.width.min || width > LIMITS.width.max)) {
    bad("width", "invalid_width", `너비는 ${LIMITS.width.min}~${LIMITS.width.max} 사이의 정수여야 합니다.`);
  }
  for (const f of ["required", "teacherOnly", "hidden"] as const) {
    if (raw[f] !== undefined && typeof raw[f] !== "boolean") bad(f, "invalid_flag", `${f}${f === "hidden" ? "은" : "는"} true 또는 false여야 합니다.`);
  }

  // 모순 조합. teacherOnly 열은 교사가 teacher_json에 쓰므로 학생 입력 전제의 설정과 함께 둘 수 없다.
  if (raw.teacherOnly === true) {
    if (raw.required === true) {
      bad("required", "teacher_only_required", "교사 전용 열은 필수로 할 수 없습니다(학생이 채우는 열이 아닙니다).");
    }
    if (typed === "image" || typed === "problem_ref") {
      bad("teacherOnly", "teacher_only_type", `${typed === "image" ? "사진" : "연습문제"} 열은 학생이 채우므로 교사 전용으로 할 수 없습니다.`);
    }
  }
  if (raw.required === true && mode === "portfolio") {
    bad("required", "portfolio_required", "포트폴리오에는 제출이 없어 필수 열을 둘 수 없습니다(필수는 수행평가 제출 때만 검사합니다).");
  }

  const extra: Raw = {};
  if (typed === "select") {
    const opts = raw.options;
    if (!Array.isArray(opts) || opts.length < 1) {
      bad("options", "invalid_options", "선택지(options)가 1개 이상 필요합니다.");
    } else if (opts.length > LIMITS.optionCount) {
      bad("options", "invalid_options", `선택지는 ${LIMITS.optionCount}개까지 둘 수 있습니다.`);
    } else {
      const cleaned: string[] = [];
      opts.forEach((o, n) => {
        const t = typeof o === "string" ? o.trim() : "";
        if (!t) bad(`options[${n}]`, "invalid_options", `${n + 1}번째 선택지가 비어 있습니다.`);
        else if (hasUnsafeChar(t)) bad(`options[${n}]`, "unsafe_text", `${n + 1}번째 선택지: ${UNSAFE_CHAR_MESSAGE}`);
        else if (t.length > LIMITS.optionLength) bad(`options[${n}]`, "invalid_options", `선택지는 ${LIMITS.optionLength}자 이하여야 합니다("${t.slice(0, 10)}…").`);
        else if (cleaned.includes(t)) bad(`options[${n}]`, "duplicate_option", `선택지 "${t}"가 중복됩니다.`);
        else cleaned.push(t);
      });
      extra.options = cleaned;
    }
  }
  if (typed === "number") {
    for (const f of ["min", "max"] as const) {
      const v = raw[f];
      if (v === undefined) continue;
      const lim = LIMITS.numberAbs;
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > lim) {
        bad(f, "invalid_range", `${f === "min" ? "최솟값(min)" : "최댓값(max)"}은 절대값 ${lim.toExponential(0).replace("e+", "×10^")} 이하의 숫자여야 합니다.`);
      } else extra[f] = v;
    }
    if (typeof extra.min === "number" && typeof extra.max === "number" && extra.min > extra.max) {
      bad("min", "invalid_range", `최솟값(${extra.min})이 최댓값(${extra.max})보다 클 수 없습니다.`);
    }
  }
  if (typed === "image" && raw.maxCount !== undefined) {
    const m = raw.maxCount;
    const { min, max } = LIMITS.imageMaxCount;
    if (!isInt(m) || m < min || m > max) bad("maxCount", "invalid_max_count", `사진 최대 장수(maxCount)는 ${min}~${max}의 정수여야 합니다.`);
    else extra.maxCount = m;
  }

  if (typed === "problem_ref" && raw.presets !== undefined) {
    const presets = parsePresets(raw.presets, { mode, rowMode, rowCount }, bad);
    if (presets && Object.keys(presets).length > 0) extra.presets = presets;
  }

  if (!ok || !typed) return null;
  const out: Raw = { key, label, type: typed };
  if (width !== undefined) out.width = width;
  Object.assign(out, extra);
  for (const f of ["required", "teacherOnly", "hidden"] as const) if (raw[f] !== undefined) out[f] = raw[f];
  return out as unknown as SheetColumn;
}

/** problem_ref 열의 행별 지정 문항(사용자 결정 T). 고정 행·수행평가에서만, 행 id는 r1…rowCount, 값은 문항 uuid(소문자로 정규화). 문항이 이 강좌의 것인지는 서비스가 본다. */
function parsePresets(
  raw: unknown,
  { mode, rowMode, rowCount }: TableContext,
  bad: (field: string, code: string, message: string) => void,
): Record<string, string> | undefined {
  if (!isObject(raw)) {
    bad("presets", "invalid_presets", "지정 문항(presets)은 행 번호별 객체여야 합니다.");
    return undefined;
  }
  if (rowMode !== "fixed" || mode !== "assessment") {
    bad("presets", "presets_not_allowed", "문항을 미리 지정하는 것은 행 수가 정해진 수행평가에서만 쓸 수 있습니다(가변 행·포트폴리오는 불가).");
    return undefined;
  }
  const limit = isInt(rowCount) ? rowCount : Infinity; // 행 수가 틀렸으면 그 오류가 따로 나오므로 행 범위는 보지 않는다
  const out: Record<string, string> = {};
  let ok = true;
  for (const [rowId, value] of Object.entries(raw)) {
    const number = FIXED_ROW_ID_PATTERN.test(rowId) ? Number(rowId.slice(1)) : 0;
    if (number < 1 || number > limit) {
      ok = false;
      bad(`presets.${rowId}`, "invalid_preset_row", `지정 문항의 행 "${rowId}"이(가) 없습니다(r1~r${limit}).`);
    } else if (typeof value !== "string" || !PROBLEM_ID_PATTERN.test(value)) {
      ok = false;
      bad(`presets.${rowId}`, "invalid_preset_problem", `${number}번째 행의 지정 문항 id가 올바르지 않습니다.`);
    } else out[rowId] = value.toLowerCase();
  }
  return ok ? out : undefined;
}

/** 제출 확인창의 교사 문구(ADR 0036). 이어진 빈 줄은 하나로 줄이고, 보이는 글자가 없는 줄은 빈 줄이다. 다듬어 비면 없는 것이다. */
function parseSubmitMessage(raw: unknown, mode: unknown, add: (path: string, code: string, message: string) => void): string | undefined {
  if (raw === undefined) return undefined;
  const bad = (code: string, message: string) => void add("submitMessage", code, `제출 확인 문구: ${message}`);
  if (typeof raw !== "string") return bad("invalid_submit_message", "글자여야 합니다.");
  const lines = raw.split(/\r\n?|[\n\u2028\u2029]/).map((line) => (/^[\s\p{Default_Ignorable_Code_Point}]*$/u.test(line) ? "" : line));
  const value = lines.filter((line, i) => line !== "" || lines[i - 1] !== "").join("\n").trim();
  if (value === "") return undefined;
  if (mode === "portfolio") return bad("submit_message_not_allowed", "포트폴리오에는 제출이 없어 둘 수 없습니다.");
  if (hasUnsafeChar(value)) return bad("unsafe_text", UNSAFE_CHAR_MESSAGE);
  if (value.length > LIMITS.submitMessageLength || value.split("\n").length > LIMITS.submitMessageLines) {
    return bad("invalid_submit_message", `${LIMITS.submitMessageLength}자, ${LIMITS.submitMessageLines}줄까지 쓸 수 있습니다.`);
  }
  return value;
}

function parseExport(
  raw: unknown,
  add: (path: string, code: string, message: string) => void,
): TemplateSchema["export"] | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) {
    add("export", "invalid_export", "export는 객체여야 합니다.");
    return undefined;
  }
  let ok = true;
  const bad = (field: string, code: string, message: string) => {
    ok = false;
    add(`export.${field}`, code, `내보내기 설정: ${message}`);
  };
  for (const k of Object.keys(raw)) if (!EXPORT_KEYS.includes(k)) bad(k, "unknown_key", `알 수 없는 항목 "${k}"입니다.`);
  const out: NonNullable<TemplateSchema["export"]> = {};
  if (raw.sheetName !== undefined) {
    const n = raw.sheetName;
    if (typeof n === "string" && hasUnsafeChar(n)) {
      bad("sheetName", "unsafe_text", UNSAFE_CHAR_MESSAGE);
    } else if (typeof n !== "string" || n.length < 1 || n.length > LIMITS.sheetNameLength) {
      bad("sheetName", "invalid_sheet_name", `엑셀 시트 이름은 1~${LIMITS.sheetNameLength}자여야 합니다.`);
    } else if (SHEET_NAME_FORBIDDEN.test(n)) {
      bad("sheetName", "invalid_sheet_name", "엑셀 시트 이름에는 : \\ / ? * [ ] 를 쓸 수 없습니다.");
    } else if (n.startsWith("'") || n.endsWith("'")) {
      bad("sheetName", "invalid_sheet_name", "엑셀 시트 이름은 작은따옴표로 시작하거나 끝날 수 없습니다.");
    } else if (n.toLowerCase() === "history") {
      bad("sheetName", "invalid_sheet_name", '"History"는 엑셀 예약 이름이라 시트 이름으로 쓸 수 없습니다.');
    } else out.sheetName = n;
  }
  if (raw.includeTeacherColumns !== undefined) {
    if (typeof raw.includeTeacherColumns !== "boolean") bad("includeTeacherColumns", "invalid_flag", "includeTeacherColumns는 true 또는 false여야 합니다.");
    else out.includeTeacherColumns = raw.includeTeacherColumns;
  }
  return ok ? out : undefined;
}

/** 열의 지정 문항을 비교용 글자로(행 번호 순). problem_ref가 아니거나 없으면 빈 문자열. */
function presetText(column: SheetColumn | undefined): string {
  if (column?.type !== "problem_ref" || !column.presets) return "";
  return presetEntries(column.presets).map(([row, id]) => `${row}=${id}`).join(",");
}

export interface MergeOptions {
  /**
   * 이 템플릿에 엔트리(학생 데이터)가 하나라도 있는가. 기본 true(안전한 쪽).
   * true: 열 삭제는 hidden으로 남기고, 같은 key의 유형·teacherOnly 변경, mode 변경, rowCount 감소,
   *       가변→고정 행 전환은 거부한다(사용자 결정 E·F, ADR 0022).
   * false: 잃을 데이터가 없으므로 삭제는 그대로 지우고 위 변경도 모두 허용한다.
   */
  hasEntries?: boolean;
}

export interface MergeResult {
  schema: TemplateSchema;
  /** 이번 수정으로 새로 숨겨진 열의 key(열 삭제와 next가 hidden: true로 명시한 열). */
  hidden: string[];
  /** 숨겼던 열을 같은 key로 되살린 key. */
  restored: string[];
}

/**
 * 템플릿 수정 병합. `next`는 parseTemplateSchema를 통과한 편집 결과다.
 * - version = previous.version + 1(next.version은 무시).
 * - key 기준 병합: next의 열 정의·순서를 따르고, next에 없는 previous 열은 hidden으로 뒤에 남긴다(데이터 보존).
 *   숨기는 모든 열은 required를 뗀다(입력 대상이 아니다).
 * - 숨긴 열의 key를 next가 다시 보내면 복원이다. 유형·teacherOnly가 같아야 한다(기존 데이터와의 일치).
 *   ADR 1절: 삭제한 열은 hidden으로 남아 key를 다른 열이 쓸 수 없다.
 * - 엔트리가 있으면(hasEntries) 같은 key의 type·teacherOnly 변경, mode 변경, rowCount 감소, growable→fixed를 거부한다.
 *   일반 표 ↔ 관찰기록 표 전환도 거부한다. 유형을 바꾸려면 새 key로 새 열을 만든다. 행 구성이나 종류를 줄이려면 템플릿을 복제해 새로 만든다.
 *   rowCount 증가와 fixed→growable은 허용한다(기존 행 id가 그대로 유효).
 * - 오류 path의 열 인덱스는 next.columns 기준이다.
 */
export function mergeTemplateSchema(
  previous: TemplateSchema,
  next: TemplateSchema,
  options: MergeOptions = {},
): Result<MergeResult> {
  const { hasEntries = true } = options;
  const issues: SchemaIssue[] = [];
  const prevByKey = new Map(previous.columns.map((c) => [c.key, c]));
  const restored: string[] = [];
  const clone = "템플릿을 복제해 새로 만드세요.";

  if (hasEntries) {
    if (previous.mode !== next.mode) {
      issues.push({ path: "mode", code: "mode_change", message: `학생 기록이 있는 템플릿은 수행평가/포트폴리오 종류를 바꿀 수 없습니다. ${clone}` });
    }
    if (previous.rowMode === "growable" && next.rowMode === "fixed") {
      issues.push({ path: "rowMode", code: "row_mode_change", message: `학생 기록이 있는 템플릿은 가변 행에서 고정 행으로 바꿀 수 없습니다(학생이 만든 행이 사라집니다). ${clone}` });
    } else if (previous.rowMode === "fixed" && next.rowMode === "growable" && previous.columns.some((c) => presetText(c) !== "")) {
      // 지정 문항(숨긴 열의 것 포함)은 고정 행에서만 있을 수 있어 전환하면 지정이 사라지거나 문서가 틀어진다(사용자 결정 T).
      issues.push({ path: "rowMode", code: "row_mode_change", message: `지정 문항이 있는 표는 가변 행으로 바꿀 수 없습니다. ${clone}` });
    } else if (previous.rowMode === "fixed" && next.rowMode === "fixed" && (next.rowCount ?? 0) < (previous.rowCount ?? 0)) {
      issues.push({ path: "rowCount", code: "row_count_decrease", message: `학생 기록이 있는 템플릿은 행 수를 ${previous.rowCount}행보다 줄일 수 없습니다. ${clone}` });
    }
  }

  next.columns.forEach((c, i) => {
    const old = prevByKey.get(c.key);
    if (!old || !hasEntries) return;
    const name = `열 "${c.label}"(${c.key})`;
    if (old.type !== c.type) {
      issues.push({
        path: `columns[${i}].type`,
        code: "type_change",
        message: old.hidden
          ? `${name}: 삭제한 열의 key를 다른 유형(${old.type}→${c.type})으로 다시 쓸 수 없습니다. 새 key로 열을 만들어 주세요.`
          : `${name}: 이미 학생이 입력했을 수 있어 유형(${old.type}→${c.type})을 바꿀 수 없습니다. 새 key로 새 열을 만들고 이 열은 삭제해 주세요.`,
      });
    } else if (Boolean(old.teacherOnly) !== Boolean(c.teacherOnly)) {
      issues.push({
        path: `columns[${i}].teacherOnly`,
        code: "teacher_only_change",
        message: `${name}: 학생 입력과 교사 값은 저장 위치가 달라 교사 전용 여부를 바꿀 수 없습니다. 새 key로 새 열을 만들어 주세요.`,
      });
    } else if (old.hidden && !c.hidden) {
      restored.push(c.key);
    }
  });
  if (hasEntries && !issues.some((i) => i.code === "row_mode_change")) {
    // 학생의 풀이가 다른 문항에 붙지 않도록 지정 문항은 바꿀 수 없다(사용자 결정 T). 새 열의 지정도 마찬가지다.
    next.columns.forEach((c, i) => {
      if (presetText(c) !== presetText(prevByKey.get(c.key))) {
        issues.push({ path: `columns[${i}].presets`, code: "presets_change", message: `열 "${c.label}"(${c.key}): 학생 기록이 있는 템플릿은 행별 지정 문항을 바꿀 수 없습니다(학생의 풀이가 다른 문항에 붙습니다). ${clone}` });
      }
    });
  }
  if (issues.length > 0) return { ok: false, issues };

  const nextKeys = new Set(next.columns.map((c) => c.key));
  const kept: SheetColumn[] = [];
  if (hasEntries) {
    for (const old of previous.columns) {
      if (!nextKeys.has(old.key)) kept.push({ ...old, hidden: true });
    }
  }
  const columns = [...next.columns, ...kept].map((c) => {
    if (!c.hidden) return c;
    const copy: SheetColumn = { ...c };
    delete copy.required;
    return copy;
  });
  const hidden = columns.filter((c) => c.hidden && prevByKey.get(c.key)?.hidden !== true && prevByKey.has(c.key)).map((c) => c.key);

  const parsed = parseTemplateSchema({ ...next, version: previous.version + 1, columns });
  if (!parsed.ok) return parsed;
  // 일반 표 ↔ 관찰기록 표 전환도 표 종류 변경이다(결정 F). 학생 열을 hidden으로만 남기는 경우도 포함한다.
  if (hasEntries && isObservationSheet(previous) !== isObservationSheet(parsed.value)) {
    return {
      ok: false,
      issues: [{ path: "columns", code: "observation_change", message: `학생 기록이 있는 템플릿은 일반 표와 관찰기록 표(교사 전용 열만 있는 표) 사이를 바꿀 수 없습니다. ${clone}` }],
    };
  }
  return { ok: true, value: { schema: parsed.value, hidden, restored } };
}
