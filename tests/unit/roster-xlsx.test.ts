import { readFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { parseRosterLines } from "@/modules/courses/roster-parse";
import { MAX_XLSX_ROWS, readXlsxLines } from "@/modules/courses/roster-xlsx";

const fixture = readFileSync(join(import.meta.dirname, "fixtures", "roster.xlsx"));

async function sheetBytes(fill: (ws: ExcelJS.Worksheet) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  fill(wb.addWorksheet("s"));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("xlsx 명단 읽기", () => {
  it("fixture: 머리글·숫자 셀·전각 숫자 문자열·서식 있는 글·수식 결과를 읽고 빈 행과 다른 시트는 무시한다", async () => {
    const parsed = parseRosterLines(await readXlsxLines(fixture));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toEqual([
      { number: 1, name: "김하늘" },
      { number: 2, name: "이도윤" },
      { number: 3, name: "박서연" },
      { number: 4, name: "최지우" },
      { number: 5, name: "정민준" },
    ]);
  });

  it("오류 줄 번호는 시트의 행 번호다", async () => {
    const bytes = await sheetBytes((ws) => {
      ws.addRow(["번호", "이름"]);
      ws.addRow([1, "김하늘"]);
      ws.addRow([]);
      ws.addRow(["x", "이도윤"]);
    });
    const parsed = parseRosterLines(await readXlsxLines(bytes));
    expect(parsed.rows).toEqual([{ number: 1, name: "김하늘" }]);
    expect(parsed.issues.map((i) => i.line)).toEqual([4]);
  });

  it("xlsx가 아닌 바이트는 400", async () => {
    const error = await readXlsxLines(new TextEncoder().encode("1\t김하늘")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
  });

  it("행이 상한을 넘으면 400", async () => {
    const bytes = await sheetBytes((ws) => {
      for (let i = 1; i <= MAX_XLSX_ROWS + 1; i++) ws.addRow([(i % 99) + 1, "가"]);
    });
    const error = await readXlsxLines(bytes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
  });

  it("시트가 없는 통합 문서는 400", async () => {
    const wb = new ExcelJS.Workbook();
    const bytes = Buffer.from(await wb.xlsx.writeBuffer());
    const error = await readXlsxLines(bytes).catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(400);
  });
});
