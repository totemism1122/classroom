import ExcelJS from "exceljs";
import { HttpError } from "@/lib/errors";
import type { ExportData, ExportRow, ExportStudent } from "./export-data";
import { LIMITS, type SheetColumn } from "./types";

// 시트 xlsx 만들기(이슈 112, ADR 0022 2절 '이슈 112' 판단). 순수 함수: DB·HTTP 없음. 값 규칙은 ADR의 '유형별 셀'·'수식 주입 방지'·'시트 이름'이다.

const FORMULA_START = /^[=+\-@\t\r]/;
const SHEET_NAME_FORBIDDEN = /[:\\/?*[\]]/g;
const SHEET_NAME_MAX = LIMITS.sheetNameLength;
// XML 1.0이 허용하지 않는 비문자(U+FFFE·FFFF)
const NONCHARS = /[\uFFFE\uFFFF]/g;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 엑셀이 수식으로 읽을 수 있는 시작 문자(`=` `+` `-` `@` 탭 CR)인가. 이런 셀은 값을 그대로 두고 서식만 텍스트(`@`)로 둔다(공유 문자열 셀은 엑셀이 수식으로 평가하지 않는다). ExcelJS 4.4는 quotePrefix 스타일을 지원하지 않는다. */
export const startsLikeFormula = (text: string): boolean => FORMULA_START.test(text);

/** 코드 포인트를 가르지 않고 UTF-16 길이 max까지만 남긴다. */
function clipUtf16(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** 앞뒤 공백·`'`(엑셀이 시트 이름 가장자리의 `'`를 거부한다)을 바뀌지 않을 때까지 지운다. */
function trimEdges(text: string): string {
  let out = text;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.trim().replace(/^'+|'+$/g, "");
  }
  return out;
}

/** 엑셀 시트 이름 규칙: 금지문자 `_`, 앞뒤 `'`·공백 제거, 31자, 빈 이름·`History` 피함, 대소문자 무시 중복은 ` (2)`처럼 31자 안에서. `used`에 소문자로 기록한다. */
export function sheetNameFor(raw: string, used: Set<string>): string {
  let base = trimEdges(clipUtf16(trimEdges(raw.replace(SHEET_NAME_FORBIDDEN, "_").replace(/[\u0000-\u001f]/g, "").replace(NONCHARS, "")), SHEET_NAME_MAX)); // 자른 뒤 끝이 '가 될 수 있어 다시 다듬는다
  if (base === "") base = "시트";
  if (base.toLowerCase() === "history") base = "History_";
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${trimEdges(clipUtf16(base, SHEET_NAME_MAX - suffix.length))}${suffix}`;
  }
  used.add(name.toLowerCase());
  return name;
}

type Header = { text: string; width: number };

const leadingHeaders = (data: ExportData): Header[] => [
  { text: "번호", width: 8 },
  { text: "이름", width: 12 },
  { text: "상태", width: 22 },
  { text: "마지막 저장 시각", width: 18 },
  { text: data.observation ? "기록 확정 시각" : "제출 시각", width: 18 },
  ...(data.options.teacherColumns ? [{ text: "총점", width: 8 }] : []),
  { text: "행", width: 10 },
];

export const columnHeader = (c: SheetColumn): Header => ({ text: c.hidden ? `${c.label} (삭제된 열)` : c.label, width: Math.min(60, Math.max(10, Math.round((c.width ?? 120) / 7))) });

export function setText(cell: ExcelJS.Cell, raw: string): void {
  cell.value = raw.replace(NONCHARS, "");
  if (startsLikeFormula(raw)) cell.numFmt = "@";
  cell.alignment = { vertical: "top", wrapText: true };
}

export function setValue(cell: ExcelJS.Cell, column: SheetColumn, value: unknown, row: Pick<ExportRow, "images">): void {
  cell.alignment = { vertical: "top", wrapText: true };
  switch (column.type) {
    case "number":
      if (typeof value === "number") cell.value = value;
      return;
    case "date": {
      if (typeof value !== "string") return;
      const m = ISO_DATE.exec(value);
      if (!m) return setText(cell, value); // 규칙에 맞지 않는 옛 값은 그대로 글자로
      cell.value = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))); // 엑셀 날짜는 시간대가 없다: UTC 자정으로 두면 어디서 열어도 같은 날짜다
      cell.numFmt = "yyyy-mm-dd";
      return;
    }
    case "checkbox":
      if (value === true) cell.value = "O";
      return;
    case "image": {
      const images = row.images[column.key] ?? [];
      if (images.length > 0) setText(cell, images.map((i) => `${i.name} → ${i.path}`).join("\n"));
      return;
    }
    case "problem_ref": {
      const ref = value as { state?: string; summary?: string } | undefined;
      if (!ref) return;
      const mark = ref.state === "hidden" ? "[비공개 문항]" : ref.state === "deleted" ? "[삭제된 문항]" : "";
      return setText(cell, [ref.summary ?? "", mark].filter((p) => p !== "").join(" "));
    }
    default:
      if (typeof value === "string" && value !== "") setText(cell, value);
  }
}

/** 셀 메모. XML 금지 문자가 남으면 comments XML이 깨진다. */
export function setNote(cell: ExcelJS.Cell, note: string | undefined): void {
  if (note !== undefined) cell.note = { texts: [{ text: note.replace(NONCHARS, "") }] };
}

function writeStudent(sheet: ExcelJS.Worksheet, data: ExportData, student: ExportStudent): void {
  const lead = leadingHeaders(data).length;
  student.rows.forEach((row, index) => {
    const out = sheet.addRow([]);
    const first = index === 0;
    const leading: (string | number | null)[] = [
      student.number,
      student.name,
      student.status,
      first ? student.lastSavedAt : null,
      first ? student.submittedAt : null,
      ...(data.options.teacherColumns ? [first ? student.score : null] : []),
      row.label,
    ];
    leading.forEach((value, i) => {
      const cell = out.getCell(i + 1);
      if (typeof value === "string") setText(cell, value);
      else if (value !== null) cell.value = value;
      cell.alignment = { vertical: "top", wrapText: true };
    });
    data.columns.forEach((column, i) => {
      const cell = out.getCell(lead + i + 1);
      setValue(cell, column, column.teacherOnly ? row.teacher[column.key] : row.cells[column.key], row);
      setNote(cell, row.notes[column.key]);
    });
  });
}

function addSheet(workbook: ExcelJS.Workbook, name: string, data: ExportData, students: ExportStudent[]): void {
  const headers = [...leadingHeaders(data), ...data.columns.map(columnHeader)];
  const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = headers.map((h) => ({ width: h.width }));
  const head = sheet.addRow([]);
  headers.forEach((h, i) => {
    const cell = head.getCell(i + 1);
    setText(cell, h.text);
    cell.font = { bold: true };
  });
  for (const student of students) writeStudent(sheet, data, student);
}

/** 출력 셀 수(머리글 제외): 학생 줄 × (앞 열 + 내보내는 열). */
export const exportCellCount = (data: ExportData): number => data.students.reduce((n, s) => n + s.rows.length, 0) * (leadingHeaders(data).length + data.columns.length);

/** 상한을 넘으면 만들기 전에 413. 학생별 시트도 전체 셀 수가 같아 나누기로는 줄지 않으므로 줄일 수 있는 옵션만 안내한다. */
export function assertExportSize(data: ExportData): void {
  if (exportCellCount(data) <= LIMITS.exportCells) return;
  const hints = [data.options.hidden ? "삭제한 열" : null, data.options.teacherColumns ? "교사 열" : null].filter((h) => h !== null);
  throw new HttpError(413, `내용이 많아 한 번에 내보낼 수 없습니다.${hints.length > 0 ? ` ${hints.join("이나 ")}을 빼고 다시 시도해 주세요.` : ""}`, "export_too_large");
}

/** xlsx 바이트. single은 시트 1장, perStudent는 학생마다 1장(학생이 없으면 빈 시트 1장). */
export async function buildExportXlsx(data: ExportData): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const used = new Set<string>();
  if (data.options.layout === "perStudent" && data.students.length > 0) {
    for (const student of data.students) addSheet(workbook, sheetNameFor(`${student.number}번${student.name ? ` ${student.name}` : ""}`, used), data, [student]);
  } else {
    addSheet(workbook, sheetNameFor(data.sheetName ?? data.templateTitle, used), data, data.students);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
