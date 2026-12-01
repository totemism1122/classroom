// 셀 값 검증과 엔트리 도움 함수(이슈 107 PATCH·제출, 이슈 108·이슈 111 화면). 순수 함수: DB·HTTP 없음.
// 값의 모양(ADR 0022가 "유형별 검증이 정한다"고 넘긴 부분은 이 파일이 기준):
//   text 문자열(≤500자) · long_text 문자열(≤10000자) · number 유한수(min/max 경계 포함)
//   date `YYYY-MM-DD` 실제 달력 날짜 · select options 중 하나 · checkbox boolean
//   image 첨부 id(uuid) 배열(≤ maxCount, 기본 1, 중복 없음; 첨부가 실제로 있고 이 셀 것인지는 이슈 109가 확인)
//   problem_ref `{ id: uuid, summary?: 문자열(≤200자) }`(문항 존재·공개 여부는 이슈 110이 확인)
// null은 모든 유형에서 '빈 값'(셀 지움)이다.

import {
  LIMITS,
  ROW_ID_PATTERN,
  type EntryData,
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
      if (value.length > max) return fail(`${max}자 이하로 써 주세요.`);
      return { ok: true, value };
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return fail("숫자여야 합니다.");
      if (column.min !== undefined && value < column.min) return fail(`${column.min} 이상이어야 합니다.`);
      if (column.max !== undefined && value > column.max) return fail(`${column.max} 이하여야 합니다.`);
      return { ok: true, value };
    }
    case "date":
      if (typeof value !== "string" || !isRealDate(value)) return fail("날짜는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.");
      return { ok: true, value };
    case "select":
      if (typeof value !== "string" || !column.options.includes(value)) {
        return fail(`선택지(${column.options.join(", ")}) 중 하나여야 합니다.`);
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
      if (value.length > max) return fail(`사진은 최대 ${max}장입니다.`);
      if (new Set(value).size !== value.length) return fail("같은 사진이 중복되었습니다.");
      return { ok: true, value };
    }
    case "problem_ref": {
      if (typeof value !== "object" || Array.isArray(value)) return fail("연습문제 참조 형식이 아닙니다.");
      const v = value as Record<string, unknown>;
      if (Object.keys(v).some((k) => k !== "id" && k !== "summary")) return fail("연습문제 참조에 알 수 없는 항목이 있습니다.");
      if (typeof v.id !== "string" || !UUID.test(v.id)) return fail("연습문제 id가 올바르지 않습니다.");
      if (v.summary !== undefined) {
        if (typeof v.summary !== "string" || v.summary.length > LIMITS.problemSummaryLength) {
          return fail(`연습문제 요약은 ${LIMITS.problemSummaryLength}자 이하의 글이어야 합니다.`);
        }
        return { ok: true, value: { id: v.id, summary: v.summary } };
      }
      return { ok: true, value: { id: v.id } };
    }
  }
}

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

/** 고정 행의 행 id(`r1`…`r<rowCount>`). 가변 행이면 null(클라이언트가 uuid로 만든다). */
export function fixedRowIds(schema: TemplateSchema): string[] | null {
  if (schema.rowMode !== "fixed") return null;
  return Array.from({ length: schema.rowCount ?? 0 }, (_, n) => `r${n + 1}`);
}

/** 이 템플릿에서 쓸 수 있는 행 id인가(고정은 r1…rN, 가변은 형식 `^[A-Za-z0-9_-]{1,40}$`; 엔트리 안 유일성은 호출자). */
export function isValidRowId(schema: TemplateSchema, rowId: string): boolean {
  const fixed = fixedRowIds(schema);
  return fixed ? fixed.includes(rowId) : ROW_ID_PATTERN.test(rowId);
}

export interface MissingRequired {
  rowId: string;
  key: string;
  label: string;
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
 * 제출용 필수 열 검사(assessment만. portfolio는 제출이 없어 빈 배열).
 * 고정 행은 모든 행(r1…rN)이 대상이라 값이 쓰이지 않은 행도 빠진 것으로 센다.
 * 가변 행은 data에 있는 행만 대상이다(행이 하나도 없는 엔트리는 호출자가 entry_empty로 막는다).
 * 학생 열만(hidden·teacherOnly 제외). 값의 형식은 쓰기 때 이미 검증되었다고 본다.
 */
export function findMissingRequired(schema: TemplateSchema, data: EntryData): MissingRequired[] {
  if (schema.mode !== "assessment") return [];
  const required = studentColumns(schema).filter((c) => c.required);
  if (required.length === 0) return [];

  const rows = new Map((data.rows ?? []).map((r) => [r.id, r.cells]));
  const rowIds = fixedRowIds(schema) ?? (data.rows ?? []).map((r) => r.id);
  const out: MissingRequired[] = [];
  rowIds.forEach((rowId, i) => {
    const cells = rows.get(rowId) ?? {};
    for (const c of required) {
      if (isEmpty(c, cells[c.key])) {
        out.push({ rowId, key: c.key, label: c.label, message: `${i + 1}번째 행의 "${c.label}"을(를) 입력해 주세요.` });
      }
    }
  });
  return out;
}
