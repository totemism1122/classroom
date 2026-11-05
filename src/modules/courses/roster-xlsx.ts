import { loadFirstSheet } from "@/lib/xlsx-load";
import type { RawRosterLine } from "./roster-parse";

// xlsx 명단 읽기. 첫 시트의 A열(번호)·B열(이름)만 쓴다. 수식·서식·다른 시트는 무시한다.

export const MAX_XLSX_ROWS = 1000;

export async function readXlsxLines(bytes: Uint8Array): Promise<RawRosterLine[]> {
  const sheet = await loadFirstSheet(bytes, { maxRows: MAX_XLSX_ROWS });
  const lines: RawRosterLine[] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    lines.push({ line: rowNumber, cells: [row.getCell(1).text, row.getCell(2).text] });
  });
  return lines;
}
