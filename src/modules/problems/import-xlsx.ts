import ExcelJS from "exceljs";
import { HttpError } from "@/lib/errors";
import { DEFAULT_XLSX_LIMITS, type XlsxLimits } from "@/lib/xlsx-guard";
import { loadFirstSheet } from "@/lib/xlsx-load";
import type { RawCell, RawProblemLine } from "./import-parse";

// 문항 xlsx 읽기와 양식 만들기. 첫 시트만 읽는다. 수식·날짜·숫자·참거짓·오류 셀은 글자로 읽지 않고 종류만 표시해 파서가 오류로 보고한다
// (숫자는 `1.50`이 `1.5`가 되듯 입력과 값이 달라지고, 날짜는 엑셀이 `3/4`를 바꾼 것이다. 순서 열의 숫자만 파서가 받는다).

export const MAX_IMPORT_SHEET_ROWS = 1000;
const MAX_IMPORT_COLUMNS = 30;
const MB = 1024 * 1024;
/** 압축을 푼 크기 상한. 명단(2MB·8MB)보다 크지만 ExcelJS가 메모리에 올리는 양이라 크게 늘리지 않는다(문항 100개 × 3칸이 수십 KB씩이어도 들어간다). */
const IMPORT_XLSX_LIMITS: XlsxLimits = {
  ...DEFAULT_XLSX_LIMITS,
  maxEntryBytes: 4 * MB,
  maxTotalBytes: 8 * MB,
  // 병합 셀은 값이 한 칸에만 있어 읽기가 헷갈리므로 받지 않는다. 열은 양식의 다섯 열이면 되고(읽기 쪽 상한과 같다) 그보다 넓은 범위는 거부한다.
  ranges: { ...DEFAULT_XLSX_LIMITS.ranges, maxColumns: MAX_IMPORT_COLUMNS, rejectMerges: true },
};

function toRawCell(cell: ExcelJS.Cell): RawCell {
  switch (cell.type) {
    case ExcelJS.ValueType.Number:
      return { text: cell.text, unsupported: "number" };
    case ExcelJS.ValueType.Boolean:
      return { text: "", unsupported: "boolean" };
    case ExcelJS.ValueType.Formula:
      return { text: "", unsupported: "formula" };
    case ExcelJS.ValueType.Date:
      return { text: "", unsupported: "date" };
    case ExcelJS.ValueType.Error:
      return { text: "", unsupported: "error" };
    default:
      return { text: cell.text };
  }
}

export async function readProblemLines(bytes: Uint8Array): Promise<RawProblemLine[]> {
  const sheet = await loadFirstSheet(bytes, { maxRows: MAX_IMPORT_SHEET_ROWS, limits: IMPORT_XLSX_LIMITS });
  if (sheet.columnCount > MAX_IMPORT_COLUMNS) throw new HttpError(400, "열이 너무 많습니다. 양식의 다섯 열만 쓰세요.", "invalid_request");
  const lines: RawProblemLine[] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    lines.push({ line: rowNumber, cells: Array.from({ length: sheet.columnCount }, (_, index) => toRawCell(row.getCell(index + 1))) });
  });
  return lines;
}

// ---- 양식 ----
// 예시 행은 그대로 올려도 통과하는 값이다(비공개로 들어간다). 본문·정답·해설 열은 텍스트 서식으로 둬서 엑셀이 `3/4`를 날짜로 바꾸지 않게 한다.

const EXAMPLES = [
  { difficulty: "하", body: "다항식 $A=2x+1$, $B=x-3$일 때 $A+B$를 구하시오.", answer: "$3x-2$", solution: "$A+B=(2x+1)+(x-3)=3x-2$", order: 1 },
  {
    difficulty: "중",
    body: "다음 표를 보고 $x=3$일 때 $y$의 값을 구하시오.\n\n| $x$ | 1 | 2 | 3 |\n|---|---|---|---|\n| $y$ | 2 | 4 | ? |",
    answer: "$6$",
    solution: "$y=2x$이므로 $x=3$일 때 $y=6$이다.",
    order: 1,
  },
  { difficulty: "상", body: "이차방정식 $x^2-5x+6=0$의 두 근의 곱을 구하시오.", answer: "$6$", solution: "근과 계수의 관계에서 두 근의 곱은 $\\frac{6}{1}=6$이다.", order: 1 },
] as const;

const GUIDE = [
  "문항 일괄 등록 안내",
  "",
  "1. '문항' 시트의 첫 줄(머리글)은 그대로 두고, 둘째 줄부터 문항을 한 줄에 하나씩 적습니다. 예시 행은 지우거나 고쳐 쓰세요. 이 '안내' 시트는 읽지 않습니다.",
  "2. 난이도: 하·중·상 중 하나(low·mid·high도 됩니다).",
  "3. 본문·정답·해설: 마크다운과 수식($...$, $$...$$)을 편집기와 같은 방식으로 씁니다. 칸 안에서 줄을 바꾸려면 Alt+Enter(맥은 Control+Option+Enter)를 누르세요. 정답·해설은 비워 둘 수 있고 본문은 필수입니다.",
  "4. 순서: 같은 난이도 안에서 앞에 올 문항의 번호입니다. 작은 수가 앞이고, 비우면 파일의 줄 순서를 따릅니다. 이미 있는 문항 뒤에 붙습니다.",
  "5. 수식 셀(=로 시작하는 셀)은 받지 않습니다. 결과가 아니라 글자를 그대로 입력하세요. 날짜로 바뀐 셀도 오류이니 칸 서식을 '텍스트'로 두세요.",
  "6. 그림은 일괄 등록으로 받지 않습니다. 등록한 뒤 문항 편집기에서 추가하세요.",
  "7. 한 번에 100문항, 파일 1MB까지입니다. 오류가 한 줄이라도 있으면 아무것도 등록되지 않으니, 미리보기에서 오류를 모두 고친 뒤 확정하세요.",
  "8. 등록된 문항은 모두 비공개로 시작합니다. 편집기에서 확인한 뒤 공개하세요.",
];

export async function buildProblemTemplate(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("문항");
  const text = { numFmt: "@", alignment: { wrapText: true, vertical: "top" } } as const;
  sheet.columns = [
    { header: "난이도", key: "difficulty", width: 10, style: { numFmt: "@", alignment: { vertical: "top" } } },
    { header: "본문", key: "body", width: 60, style: text },
    { header: "정답", key: "answer", width: 30, style: text },
    { header: "해설", key: "solution", width: 50, style: text },
    { header: "순서", key: "order", width: 8, style: { alignment: { vertical: "top" } } },
  ];
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const example of EXAMPLES) sheet.addRow(example);

  const guide = workbook.addWorksheet("안내");
  guide.getColumn(1).width = 110;
  guide.getColumn(1).alignment = { wrapText: true, vertical: "top" };
  GUIDE.forEach((line, index) => {
    const row = guide.addRow([line]);
    if (index === 0) row.font = { bold: true };
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
