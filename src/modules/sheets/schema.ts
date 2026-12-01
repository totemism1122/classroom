// 시트 템플릿 schema_json의 검증과 수정 병합(ADR 0022 1절, ARCHITECTURE 3절). 순수 함수: DB·HTTP 없음.
// 라우트는 parseTemplateSchema의 issues를 400 본문에 그대로 쓴다(메시지는 한국어, "어느 열의 무엇이 틀렸는지").
// 셀 값 검증과 엔트리 도움 함수는 cells.ts.

import {
  COLUMN_KEY_PATTERN,
  COLUMN_TYPES,
  LIMITS,
  ROW_MODES,
  SHEET_MODES,
  type ColumnType,
  type Result,
  type SchemaIssue,
  type SheetColumn,
  type TemplateSchema,
} from "./types";

const TOP_KEYS = ["version", "mode", "layout", "rowMode", "rowCount", "columns", "export"];
const COMMON_KEYS = ["key", "label", "type", "width", "required", "teacherOnly", "hidden"];
const TYPE_KEYS: Record<ColumnType, string[]> = {
  text: [],
  long_text: [],
  number: ["min", "max"],
  date: [],
  select: ["options"],
  checkbox: [],
  image: ["maxCount"],
  problem_ref: [],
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
    if (Array.isArray(v)) return `[${v.map(text).join(", ")}]`;
    if (isObject(v)) {
      return `{${Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => `${JSON.stringify(k)}: ${text(x)}`)
        .join(", ")}}`;
    }
    return JSON.stringify(v);
  };
  return Buffer.byteLength(text(value), "utf8");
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
  if (!isInt(version) || version < 1) add("version", "invalid_version", "version은 1 이상의 정수여야 합니다.");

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
      const col = parseColumn(raw, i, mode, seen, add);
      if (col) columns.push(col);
    });
  }

  const exp = parseExport(input.export, add);

  if (issues.length > 0) return { ok: false, issues };

  const schema: TemplateSchema = {
    version: version as number,
    mode: mode as TemplateSchema["mode"],
    layout: "rows",
    rowMode: rowMode as TemplateSchema["rowMode"],
    ...(rowMode === "fixed" ? { rowCount: input.rowCount as number } : {}),
    columns,
    ...(exp ? { export: exp } : {}),
  };
  if (jsonbTextBytes(schema) > LIMITS.schemaBytes) {
    return {
      ok: false,
      issues: [{ path: "", code: "schema_too_large", message: "시트 구성이 너무 큽니다(256KB 이하). 열이나 선택지를 줄여 주세요." }],
    };
  }
  return { ok: true, value: schema };
}

function parseColumn(
  raw: unknown,
  index: number,
  mode: unknown,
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
  const allowed = typed ? [...COMMON_KEYS, ...TYPE_KEYS[typed]] : COMMON_KEYS;
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) {
      bad(k, "unknown_key", typed ? `${typed} 유형에는 "${k}" 항목이 없습니다.` : `알 수 없는 항목 "${k}"입니다.`);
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
  else if (label.length > LIMITS.labelLength) bad("label", "invalid_label", `라벨은 ${LIMITS.labelLength}자 이하여야 합니다.`);

  const { width } = raw;
  if (width !== undefined && (!isInt(width) || width < LIMITS.width.min || width > LIMITS.width.max)) {
    bad("width", "invalid_width", `너비는 ${LIMITS.width.min}~${LIMITS.width.max} 사이의 정수여야 합니다.`);
  }
  for (const f of ["required", "teacherOnly", "hidden"] as const) {
    if (raw[f] !== undefined && typeof raw[f] !== "boolean") bad(f, "invalid_flag", `${f}는 true 또는 false여야 합니다.`);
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
      if (typeof v !== "number" || !Number.isFinite(v)) bad(f, "invalid_range", `${f === "min" ? "최솟값(min)" : "최댓값(max)"}은 유한한 숫자여야 합니다.`);
      else extra[f] = v;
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

  if (!ok || !typed) return null;
  const out: Raw = { key, label, type: typed };
  if (width !== undefined) out.width = width;
  Object.assign(out, extra);
  for (const f of ["required", "teacherOnly", "hidden"] as const) if (raw[f] !== undefined) out[f] = raw[f];
  return out as unknown as SheetColumn;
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
    if (typeof n !== "string" || n.length < 1 || n.length > LIMITS.sheetNameLength) {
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
