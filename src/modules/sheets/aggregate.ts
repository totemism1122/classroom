import { loadExport, type ExportRow, type ExportStudent } from "./export-data";
import type { SheetColumn } from "./types";

// 템플릿별 집계 보기의 읽기(이슈 152, ADR 0022 2절). 새 조회 경로를 만들지 않고 내보내기와 같은 loadExport(소유자 조건, 절대 규칙 2)를 쓴다.
// 학생 열은 화면에 보일 글(display)로 풀어 읽기만 하고, 쓰기는 기존 교사 PATCH(`If-Match`, teacherOnly 열·총점)를 엔트리마다 부른다.

export type AggregateColumn = { key: string; label: string; type: SheetColumn["type"]; teacherOnly: boolean; options: string[]; min: number | null; max: number | null };

export type AggregateRow = {
  /** 학생 id + 행 id(목록 key) */
  key: string;
  studentId: string;
  /** 엔트리가 없으면 null(쓸 수 없다) */
  entryId: string | null;
  version: number;
  number: number;
  name: string | null;
  status: string;
  /** 엔트리 총점. 한 학생의 여러 행 중 첫 행에만 싣는다 */
  score: number | null;
  /** 이 행이 학생의 첫 행인가(총점 입력 칸을 둔다) */
  first: boolean;
  rowId: string | null;
  rowLabel: number | string;
  /** 학생 열의 화면 글 */
  cells: Record<string, string>;
  /** teacherOnly 열의 값(그대로) */
  teacher: Record<string, unknown>;
};

export type Aggregate = { templateTitle: string; observation: boolean; columns: AggregateColumn[]; rows: AggregateRow[] };

function displayOf(column: SheetColumn, value: unknown, row: ExportRow): string {
  if (column.type === "image") return `사진 ${row.images[column.key]?.length ?? 0}장`;
  if (value === undefined || value === null) return "";
  if (column.type === "checkbox") return value === true ? "예" : "아니오";
  if (column.type === "problem_ref") {
    const ref = value as { summary?: string; state?: string };
    return ref.summary ?? (ref.state === "deleted" ? "(삭제된 문항)" : "(비공개 문항)");
  }
  return String(value);
}

const toRow = (student: ExportStudent, row: ExportRow, index: number, studentColumns: SheetColumn[]): AggregateRow => ({
  key: `${student.studentId}:${row.rowId ?? "-"}`,
  studentId: student.studentId,
  entryId: student.entryId,
  version: student.version,
  number: student.number,
  name: student.name,
  status: student.status,
  score: index === 0 ? student.score : null,
  first: index === 0,
  rowId: row.rowId,
  rowLabel: row.label,
  cells: Object.fromEntries(studentColumns.map((c) => [c.key, displayOf(c, row.cells[c.key], row)])),
  teacher: row.teacher,
});

/** 내 강좌의 템플릿 집계(숨긴 열 제외, 교사 열 포함). 남의 강좌는 403, 없는 템플릿은 404. */
export async function loadAggregate(teacherId: string, courseId: string, templateId: string): Promise<Aggregate> {
  const data = await loadExport(teacherId, courseId, templateId, { layout: "single", teacherColumns: true, hidden: false });
  const studentColumns = data.columns.filter((c) => !c.teacherOnly);
  return {
    templateTitle: data.templateTitle,
    observation: data.observation,
    columns: data.columns.map((c) => ({
      key: c.key,
      label: c.label,
      type: c.type,
      teacherOnly: c.teacherOnly === true,
      options: c.type === "select" ? c.options : [],
      min: c.type === "number" ? (c.min ?? null) : null,
      max: c.type === "number" ? (c.max ?? null) : null,
    })),
    rows: data.students.flatMap((s) => s.rows.map((row, index) => toRow(s, row, index, studentColumns))),
  };
}
