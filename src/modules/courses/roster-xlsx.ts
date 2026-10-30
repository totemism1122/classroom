import ExcelJS from "exceljs";
import { HttpError } from "@/lib/errors";
import { assertSafeXlsx } from "@/lib/xlsx-guard";
import type { RawRosterLine } from "./roster-parse";

// xlsx 명단 읽기. 첫 시트의 A열(번호)·B열(이름)만 쓴다. 수식·서식·다른 시트는 무시한다.
// ExcelJS는 파일 전체를 메모리에 올린다. 본문 크기 상한(요청 단계)과 행 수 상한으로 막는다.

export const MAX_XLSX_ROWS = 1000;

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

export async function readXlsxLines(bytes: Uint8Array): Promise<RawRosterLine[]> {
  await assertSafeXlsx(bytes); // 압축 폭탄 방지: ExcelJS가 항목을 메모리에 풀기 전에 실제 풀린 크기를 센다
  const workbook = new ExcelJS.Workbook();
  try {
    // ExcelJS의 d.ts는 옛 Buffer 타입을 요구한다. 런타임에는 Node Buffer면 충분하다.
    await workbook.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  } catch {
    // 내부 오류 메시지에는 파일 내용이 섞일 수 있어 응답에 싣지 않는다.
    throw invalid("xlsx 파일을 읽을 수 없습니다.");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw invalid("시트가 없는 파일입니다.");
  if (sheet.rowCount > MAX_XLSX_ROWS) throw invalid(`행이 너무 많습니다. ${MAX_XLSX_ROWS}행 이하로 줄여 주세요.`);

  const lines: RawRosterLine[] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    lines.push({ line: rowNumber, cells: [row.getCell(1).text, row.getCell(2).text] });
  });
  return lines;
}
