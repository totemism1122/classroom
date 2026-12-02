// 셀 값 검증과 엔트리 도움 함수(이슈 107 PATCH·제출, 108·111 화면). 순수 함수: DB·HTTP 없음.
// 값의 모양(ADR 0022가 "유형별 검증이 정한다"고 넘긴 부분은 이 파일이 기준):
//   text 문자열(≤500자) · long_text 문자열(≤10000자) · number 유한수(|x| ≤ 1e15, min/max 경계 포함)
//   date `YYYY-MM-DD` 실제 날짜(연도 1900~2100) · select options 중 하나 · checkbox boolean
//   image 첨부 id(uuid, 소문자로 정규화) 배열(≤ maxCount, 기본 1, 중복 없음; 첨부가 실제로 있고 이 셀 것인지는 이슈 109가 확인)
//   problem_ref `{ id: uuid }`(소문자로 정규화; 문항 존재·공개 여부와 summary는 이슈 110이 서버에서 채운다.
//     학생 입력의 summary는 검사 없이 버린다)
// null은 모든 유형에서 '빈 값'(셀 지움)이다. 문자열에는 NUL·외톨이 서로게이트를 허용하지 않는다.
//
// 검증은 **쓸 때만** 한다. 엔트리가 있는 템플릿도 select 선택지 제거·maxCount 감소·number 범위 축소를 허용하므로
// 저장된 기존 값이 새 규칙 밖일 수 있다. 읽기·화면·내보내기(이슈 108·112)는 이런 값을 견뎌야 한다.
// 쓰기는 보낸 값만 새 규칙으로 검사하므로 줄이는 방향(3장 → 2장 등)은 새 상한 안이면 통과한다.

import { UNSAFE_CHAR_MESSAGE, hasUnsafeChar } from "./text";
import {
  LIMITS,
  ROW_ID_PATTERN,
  type EntryData,
  type ProblemRefValue,
  type SheetColumn,
  type TemplateSchema,
} from "./types";

export type CellCheck = { ok: true; value: unknown } | { ok: false; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealDate(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < LIMITS.dateYear.min || y > LIMITS.dateYear.max) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** 열 유형에 맞는 값인지 검사하고 정규화한 값을 돌려준다. 메시지는 한국어(열 라벨 포함). */
export function validateCellValue(column: SheetColumn, value: unknown): CellCheck {
  const fail = (m: string): CellCheck => ({ ok: false, message: `"${column.label}": ${m}` });
  if (value === null) return { ok: true, value: null };

  switch (column.type) {
    case "text":
    case "long_text": {
      const max = column.type === "text" ? LIMITS.textLength : LIMITS.longTextLength;
      if (typeof value !== "string") return fail("글(문자열)이어야 합니다.");
      if (hasUnsafeChar(value)) return fail(UNSAFE_CHAR_MESSAGE);
      if (value.length > max) return fail(`${max}자 이하로 써 주세요.`);
      return { ok: true, value };
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > LIMITS.numberAbs) {
        return fail("절대값 10^15 이하의 숫자여야 합니다.");
      }
      if (column.min !== undefined && value < column.min) return fail(`${column.min} 이상이어야 합니다.`);
      if (column.max !== undefined && value > column.max) return fail(`${column.max} 이하여야 합니다.`);
      return { ok: true, value };
    }
    case "date":
      if (typeof value !== "string" || !isRealDate(value)) return fail(`날짜는 YYYY-MM-DD 형식의 실제 날짜(${LIMITS.dateYear.min}~${LIMITS.dateYear.max}년)여야 합니다.`);
      return { ok: true, value };
    case "select":
      if (typeof value !== "string" || !column.options.includes(value)) {
        return fail("선택지 중 하나여야 합니다.");
      }
      return { ok: true, value };
    case "checkbox":
      if (typeof value !== "boolean") return fail("체크 여부(true/false)여야 합니다.");
      return { ok: true, value };
    case "image": {
      const max = column.maxCount ?? LIMITS.imageDefaultMaxCount;
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && UUID.test(v))) {
        return fail("사진 첨부 id의 목록이어야 합니다.");
      }
      const ids = value.map((v: string) => v.toLowerCase());
      if (ids.length > max) return fail(`사진은 최대 ${max}장입니다.`);
      if (new Set(ids).size !== ids.length) return fail("같은 사진이 중복되었습니다.");
      return { ok: true, value: ids };
    }
    case "problem_ref": {
      if (typeof value !== "object" || Array.isArray(value)) return fail("연습문제 참조 형식이 아닙니다.");
      const v = value as Record<string, unknown>;
      if (Object.keys(v).some((k) => k !== "id" && k !== "summary")) return fail("연습문제 참조에 알 수 없는 항목이 있습니다.");
      if (typeof v.id !== "string" || !UUID.test(v.id)) return fail("연습문제 id가 올바르지 않습니다.");
      const ref: ProblemRefValue = { id: v.id.toLowerCase() };
      return { ok: true, value: ref };
    }
  }
}

/**
 * 관찰기록 표인가: 학생 열(숨기지 않은 비 teacherOnly 열)이 0개인 템플릿(사용자 결정 H).
 * 학생에게 보이지 않는다(학생 경로의 목록·entries/mine·쓰기·제출·첨부에서 제외, 미게시 템플릿과 같은 403).
 * parseTemplateSchema가 이런 템플릿을 assessment·고정 행으로 제한한다.
 */
export const isObservationSheet = (schema: TemplateSchema): boolean =>
  !schema.columns.some((c) => !c.hidden && !c.teacherOnly);

/** 학생이 보고 쓰는 열(hidden·teacherOnly 제외). */
export const studentColumns = (schema: TemplateSchema): SheetColumn[] =>
  schema.columns.filter((c) => !c.hidden && !c.teacherOnly);

/** 교사가 쓰는 열(teacherOnly이고 hidden 아님). */
export const teacherColumns = (schema: TemplateSchema): SheetColumn[] =>
  schema.columns.filter((c) => !c.hidden && c.teacherOnly);

export type Actor = "student" | "teacher";

export type WritableColumn =
  | { ok: true; column: SheetColumn }
  | { ok: false; code: "unknown_column" | "hidden_column" | "teacher_only_column" | "student_column"; status: 400 | 403; message: string };

/**
 * PATCH 한 건의 열 key가 이 사람이 쓸 수 있는 열인지(절대 규칙 4). 상태 400/403은 ADR 0022 3절의 검사 순서에서
 * 형식(④)은 400, 열 종류(⑤)는 403이다.
 */
export function resolveWritableColumn(schema: TemplateSchema, key: string, actor: Actor): WritableColumn {
  const column = schema.columns.find((c) => c.key === key);
  if (!column) return { ok: false, code: "unknown_column", status: 400, message: `"${key}" 열이 없습니다.` };
  if (column.hidden) return { ok: false, code: "hidden_column", status: 400, message: `"${column.label}" 열은 삭제되어 쓸 수 없습니다.` };
  if (actor === "student" && column.teacherOnly) {
    return { ok: false, code: "teacher_only_column", status: 403, message: `"${column.label}" 열은 교사만 쓸 수 있습니다.` };
  }
  if (actor === "teacher" && !column.teacherOnly) {
    return { ok: false, code: "student_column", status: 403, message: `"${column.label}" 열은 학생이 입력하는 열이라 교사가 수정할 수 없습니다. 메모를 남겨 주세요.` };
  }
  return { ok: true, column };
}

/** 이 칸에 교사가 미리 지정한 문항 id(사용자 결정 T). problem_ref 열이 아니거나 지정이 없으면 undefined. 지정은 고정 행의 칸에만 있다. */
export function presetProblemId(column: SheetColumn, rowId: string): string | undefined {
  return column.type === "problem_ref" && column.presets && Object.hasOwn(column.presets, rowId) ? column.presets[rowId] : undefined;
}

/** 고정 행의 행 id(`r1`…`r<rowCount>`). 가변 행이면 null(클라이언트가 uuid로 만든다). */
export function fixedRowIds(schema: TemplateSchema): string[] | null {
  if (schema.rowMode !== "fixed") return null;
  return Array.from({ length: schema.rowCount ?? 0 }, (_, n) => `r${n + 1}`);
}

// 객체 키로 쓰일 때 프로토타입을 건드리는 이름은 행 id로 받지 않는다.
const RESERVED_ROW_IDS = new Set(["__proto__", "constructor", "prototype"]);

/** 이 템플릿에서 쓸 수 있는 행 id인가(고정은 r1…rN, 가변은 형식 `^[A-Za-z0-9_-]{1,40}$`; 엔트리 안 유일성은 호출자). */
export function isValidRowId(schema: TemplateSchema, rowId: string): boolean {
  const fixed = fixedRowIds(schema);
  return fixed ? fixed.includes(rowId) : ROW_ID_PATTERN.test(rowId) && !RESERVED_ROW_IDS.has(rowId);
}

export interface MissingRequired {
  /** 행 자체가 없어서 빠진 경우(가변 행이 하나도 없음)는 null. */
  rowId: string | null;
  key: string | null;
  label: string | null;
  /** 400 본문용. 예: `2번째 행의 "풀이"을(를) 입력해 주세요.` */
  message: string;
}

function isEmpty(column: SheetColumn, v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (column.type === "checkbox") return v !== true; // 필수 체크박스는 체크(true)해야 한다.
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

/**
 * 제출용 필수 열 검사(assessment만. portfolio는 제출이 없어 빈 배열). 사용자 결정 G.
 * - 고정 행: r1…rN 모든 행의 필수 열(값이 쓰이지 않은 행도 빠진 것으로 센다).
 * - 가변 행: 행이 최소 1개 있어야 하고(필수 열이 있는데 0행이면 행 없음으로 보고), 있는 행의 필수 열을 본다.
 * 학생 열만(hidden·teacherOnly 제외). 값의 형식은 쓰기 때 이미 검증되었다고 본다.
 * 저장한 적 없는 empty 상태 엔트리의 제출은 status로 호출자가 먼저 `entry_empty`로 막는다(ADR 0022 2절).
 */
export function findMissingRequired(schema: TemplateSchema, data: EntryData): MissingRequired[] {
  if (schema.mode !== "assessment") return [];
  const required = studentColumns(schema).filter((c) => c.required);
  if (required.length === 0) return [];

  const rows = new Map((data.rows ?? []).map((r) => [r.id, r.cells]));
  const rowIds = fixedRowIds(schema) ?? (data.rows ?? []).map((r) => r.id);
  if (rowIds.length === 0) {
    return [{ rowId: null, key: null, label: null, message: "행을 1개 이상 입력해 주세요." }];
  }
  const out: MissingRequired[] = [];
  rowIds.forEach((rowId, i) => {
    const cells = rows.get(rowId) ?? {};
    for (const c of required) {
      // 상속 속성(toString 등)을 값으로 읽지 않는다.
      const value = Object.hasOwn(cells, c.key) ? cells[c.key] : undefined;
      // 교사가 문항을 지정한 칸은 학생이 채울 수 없어 채워진 것으로 본다(사용자 결정 T).
      if (isEmpty(c, value) && presetProblemId(c, rowId) === undefined) {
        out.push({ rowId, key: c.key, label: c.label, message: `${i + 1}번째 행의 "${c.label}"을(를) 입력해 주세요.` });
      }
    }
  });
  return out;
}
