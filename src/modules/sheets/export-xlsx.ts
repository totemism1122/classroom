import ExcelJS from "exceljs";
import type { ExportData, ExportRow, ExportStudent } from "./export-data";
import type { SheetColumn } from "./types";

// 시트 xlsx 만들기(이슈 112, ADR 0022 2절 '이슈 112' 판단). 순수 함수: DB·HTTP 없음. 값 규칙은 ADR의 '유형별 셀'·'수식 주입 방지'·'시트 이름'이다.

const FORMULA_START = /^[=+\-@\t\r]/;
const SHEET_NAME_FORBIDDEN = /[:\\/?*[\]]/g;
const SHEET_NAME_MAX = 31;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 엑셀이 수식으로 읽을 수 있는 시작 문자(`=` `+` `-` `@` 탭 CR)면 앞에 `'`를 붙인다(CSV·xlsx 수식 주입 방지). 바뀌었는지도 알려 준다. */
export function guardFormula(text: string): { text: string; guarded: boolean } {
  return FORMULA_START.test(text) ? { text: `'${text}`, guarded: true } : { text, guarded: false };
}

/** 코드 포인트를 가르지 않고 UTF-16 길이 max까지만 남긴다. */
function clipUtf16(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** 엑셀 시트 이름 규칙: 금지문자 `_`, 앞뒤 `'`·공백 제거, 31자, 빈 이름·`History` 피함, 대소문자 무시 중복은 ` (2)`처럼 31자 안에서. `used`에 소문자로 기록한다. */
export function sheetNameFor(raw: string, used: Set<string>): string {
  let base = clipUtf16(raw.replace(SHEET_NAME_FORBIDDEN, "_").replace(/[\u0000-\u001f]/g, "").trim().replace(/^'+|'+$/g, "").trim(), SHEET_NAME_MAX);
  if (base === "") base = "시트";
  if (base.toLowerCase() === "history") base = "History_";
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${clipUtf16(base, SHEET_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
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

const columnHeader = (c: SheetColumn): Header => ({ text: c.hidden ? `${c.label} (삭제된 열)` : c.label, width: Math.min(60, Math.max(10, Math.round((c.width ?? 120) / 7))) });

function setText(cell: ExcelJS.Cell, raw: string): void {
  const { text, guarded } = guardFormula(raw);
  cell.value = text;
  if (guarded) cell.numFmt = "@";
  cell.alignment = { vertical: "top", wrapText: true };
}

function setValue(cell: ExcelJS.Cell, column: SheetColumn, value: unknown, row: ExportRow): void {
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
      const note = row.notes[column.key];
      if (note !== undefined) cell.note = { texts: [{ text: note }] };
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
