import ExcelJS from "exceljs";
import JSZip from "jszip";

// 범위 폭주 시험용 xlsx 변조 도구. 정상 파일(ExcelJS가 만든 것)의 시트·워크북 XML에 위험한 조각을 끼워 넣는다.
// 이 파일로 만든 입력은 반드시 xlsx-load의 로더(ignoreNodes·정의된 이름 제거)를 거쳐서만 ExcelJS에 넘긴다: 그냥 ExcelJS에 넘기면 시험 프로세스가 죽는다.

/** 번호·이름 두 열(명단 모양)의 정상 파일. 둘째 시트도 만든다(sheet2.xml). */
export async function plainWorkbook(rows: (string | number)[][] = [[1, "김하늘"], [2, "이도윤"]], header?: string[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("s");
  if (header) ws.addRow(header);
  for (const row of rows) ws.addRow(row);
  wb.addWorksheet("둘째").addRow(["x"]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

type Edits = {
  /** 첫 시트(xl/worksheets/sheet1.xml)의 `</worksheet>` 앞에 끼울 조각 */
  sheet1?: string;
  /** 둘째 시트(xl/worksheets/sheet2.xml)의 `</worksheet>` 앞에 끼울 조각 */
  sheet2?: string;
  /** xl/workbook.xml의 `</sheets>` 뒤에 끼울 조각 */
  workbookAfterSheets?: string;
  /** 새로 더하는 항목(이름 → 내용) */
  extraEntries?: Record<string, string>;
};

export async function tamper(bytes: Buffer, edits: Edits): Promise<Buffer> {
  const zip = await JSZip.loadAsync(bytes);
  const patch = async (name: string, marker: string, insert: string | undefined, where: "before" | "after") => {
    if (insert === undefined) return;
    const xml = await zip.file(name)!.async("string");
    if (!xml.includes(marker)) throw new Error(`${name}에 ${marker}가 없다`);
    zip.file(name, where === "before" ? xml.replace(marker, insert + marker) : xml.replace(marker, marker + insert));
  };
  await patch("xl/worksheets/sheet1.xml", "</worksheet>", edits.sheet1, "before");
  await patch("xl/worksheets/sheet2.xml", "</worksheet>", edits.sheet2, "before");
  await patch("xl/workbook.xml", "</sheets>", edits.workbookAfterSheets, "after");
  for (const [name, content] of Object.entries(edits.extraEntries ?? {})) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export const FULL = "A1:XFD1048576";
export const mergeCells = (refs: string[]) => `<mergeCells count="${refs.length}">${refs.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
export const listValidation = (sqref: string) => `<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="${sqref}"><formula1>"하,중,상"</formula1></dataValidation></dataValidations>`;
export const conditionalFormat = (sqref: string) =>
  `<conditionalFormatting sqref="${sqref}"><cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"x"</formula></cfRule></conditionalFormatting>`;
export const definedName = (range: string) => `<definedNames><definedName name="전체">${range}</definedName></definedNames>`;
