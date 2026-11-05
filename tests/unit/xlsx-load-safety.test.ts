import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { stripDefinedNames } from "@/lib/xlsx-load";
import { readXlsxLines } from "@/modules/courses/roster-xlsx";
import { parseProblemLines } from "@/modules/problems/import-parse";
import { readProblemLines } from "@/modules/problems/import-xlsx";
import { conditionalFormat, definedName, FULL, listValidation, mergeCells, plainWorkbook, tamper } from "../support/xlsx-tamper";

// 범위 폭주 방어(ADR 0018 이력 #53 (7)). ExcelJS는 병합·데이터 유효성·정의된 이름의 범위를 로드 중에 셀 단위로 펼치므로
// 로더가 ignoreNodes로 시트의 범위 노드를 읽지 않고 정의된 이름을 지운다. 위험한 입력은 이 시험에서도 로더로만 읽는다(ExcelJS에 직접 넘기면 프로세스가 죽는다).

const FAST_MS = 5_000;
const NAMES = ["김하늘", "이도윤"];
const rosterNames = async (bytes: Buffer) => (await readXlsxLines(bytes)).map((line) => line.cells[1]);
const status = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  return error instanceof HttpError ? error.status : error === undefined ? 200 : -1;
};

async function expectReadsFast(bytes: Buffer): Promise<void> {
  const started = Date.now();
  expect(await rosterNames(bytes)).toEqual(NAMES);
  expect(Date.now() - started).toBeLessThan(FAST_MS);
}

describe("정의된 이름 제거 (ignoreNodes가 닿지 않는 워크북 쪽)", () => {
  it("블록이 있으면 지워서 다시 묶고, 없으면 같은 바이트를 그대로 돌려준다", async () => {
    const plain = await plainWorkbook();
    expect(await stripDefinedNames(plain)).toBe(plain);
    const withName = await tamper(plain, { workbookAfterSheets: definedName(`'s'!$A$1:$XFD$1048576`) });
    const stripped = await stripDefinedNames(withName);
    expect(await (await JSZip.loadAsync(stripped)).file("xl/workbook.xml")!.async("string")).not.toContain("definedName");
  });

  it("블록 밖의 `<definedName`·접두어가 붙은 것·주석 속의 것이 남으면 400", async () => {
    const plain = await plainWorkbook();
    for (const insert of [`<definedName name="a">'s'!$A$1:$XFD$1048576</definedName>`, `<definedNames><definedName name="a">x</definedName></definedNames><x:definedName name="b">y</x:definedName>`, `<!-- <definedName name="c">x</definedName> -->`]) {
      expect(await status(stripDefinedNames(await tamper(plain, { workbookAfterSheets: insert })))).toBe(400);
    }
  });

  it("닫는 태그 없는 `<definedNames>`는 남은 `<definedName`으로 400, 빈 `<definedNames/>`는 지운다", async () => {
    const plain = await plainWorkbook();
    expect(await status(stripDefinedNames(await tamper(plain, { workbookAfterSheets: `<definedNames><definedName name="a">x</definedName>` })))).toBe(400);
    expect(await status(stripDefinedNames(await tamper(plain, { workbookAfterSheets: `<definedNames/>` })))).toBe(200);
  });
});

describe("범위 폭주 입력은 로더를 거치면 빠르고 값은 그대로 읽힌다", () => {
  it("(c) 정의된 이름이 시트 전체 범위를 가리킴: 칸마다 펼치지 않는다", async () => {
    await expectReadsFast(await tamper(await plainWorkbook(), { workbookAfterSheets: definedName(`'s'!$A$1:$XFD$1048576`) }));
  });

  it("전체 범위 병합·전체 범위 데이터 유효성·전체 범위 조건부 서식", async () => {
    const plain = await plainWorkbook();
    await expectReadsFast(await tamper(plain, { sheet1: mergeCells([FULL]) }));
    await expectReadsFast(await tamper(plain, { sheet1: listValidation(FULL) }));
    await expectReadsFast(await tamper(plain, { sheet1: conditionalFormat(FULL) }));
    await expectReadsFast(await tamper(plain, { sheet1: `<hyperlinks><hyperlink ref="${FULL}" location="x"/></hyperlinks><autoFilter ref="${FULL}"/>` }));
  });

  it("병합 4만 개(1행짜리, 압축 해제 1MB)와 300만 칸 범위", async () => {
    const plain = await plainWorkbook();
    await expectReadsFast(await tamper(plain, { sheet1: mergeCells(Array.from({ length: 40_000 }, () => "A1:B1")) }));
    await expectReadsFast(await tamper(plain, { sheet1: mergeCells(["A1:C1000000"]) }));
  });

  it("병합 10만 개(압축 해제 2.5MB)는 명단의 압축 해제 상한(항목당 2MB)에서 먼저 400이고 빠르다 · 문항 가져오기(4MB)는 읽힌다", async () => {
    const bytes = await tamper(await plainWorkbook(), { sheet1: mergeCells(Array.from({ length: 100_000 }, () => "A1:B1")) });
    const started = Date.now();
    expect(await status(readXlsxLines(bytes))).toBe(400);
    expect(Date.now() - started).toBeLessThan(FAST_MS);
    const lines = await readProblemLines(bytes);
    expect(lines.map((line) => line.cells[1].text)).toEqual(NAMES);
    expect(Date.now() - started).toBeLessThan(2 * FAST_MS);
  });

  it("둘째 시트에 숨겨도 같다(ExcelJS는 모든 시트를 읽는다)", async () => {
    await expectReadsFast(await tamper(await plainWorkbook(), { sheet2: mergeCells([FULL]) + listValidation(FULL) }));
  });

  it("(a) 주석 속 따옴표로 스캐너 방식의 검사를 속이는 입력: 실제 유효성·병합이 주석 사이에 끼어 있다", async () => {
    const trick = `<!-- <hyperlink a=' -->${listValidation(FULL)}${mergeCells([FULL])}<!-- ' -->`;
    await expectReadsFast(await tamper(await plainWorkbook(), { sheet1: trick }));
  });

  it("(b) 시트로 읽히는 이름의 변종 항목(sheet7.xml.bak·sheet1.xmlz 등)에 숨겨도 같다", async () => {
    const bomb = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/>${mergeCells([FULL])}${listValidation(FULL)}</worksheet>`;
    const bytes = await tamper(await plainWorkbook(), {
      extraEntries: { "xl/worksheets/sheet7.xml.bak": bomb, "xl/worksheets/sheet8.xmlz": bomb, "xl/worksheets/sheet9.xml": bomb },
    });
    await expectReadsFast(bytes);
  });

  it("(오탐) 열 전체 드롭다운·열 전체 조건부 서식이 든 정상 명단은 통과한다(학교 양식에 흔하다)", async () => {
    const plain = await plainWorkbook();
    await expectReadsFast(await tamper(plain, { sheet1: listValidation("C2:C1048576") }));
    await expectReadsFast(await tamper(plain, { sheet1: conditionalFormat("A1:A1048576") }));
    await expectReadsFast(await tamper(plain, { sheet1: listValidation("C2:C1048576") + conditionalFormat("B1:B1048576") + `<cols><col min="1" max="16384" width="9"/></cols>` }));
  });
});

describe("문항 가져오기: 병합은 읽지 않으므로 종속 칸이 빈 칸이다", () => {
  const header = ["난이도", "본문", "정답", "해설"];
  const parse = async (rows: string[][], merged: string[]) => {
    const bytes = await tamper(await plainWorkbook(rows, header), { sheet1: mergeCells(merged) });
    return parseProblemLines(await readProblemLines(bytes));
  };

  it("본문 칸을 두 행에 걸쳐 병합하면 둘째 행은 본문이 비어 있다는 오류이고 값이 복제되지 않는다", async () => {
    const parsed = await parse([["하", "본문 하나", "", ""], ["", "", "", ""]], ["B2:B3"]);
    expect(parsed.rows.map((row) => row.bodyMd)).toEqual(["본문 하나"]);
    expect(parsed.issues).toEqual([]); // 둘째 행은 전부 빈 줄이라 건너뛴다
    const filled = await parse([["하", "본문 하나", "", ""], ["중", "", "정답", ""]], ["B2:B3"]);
    expect(filled.rows.map((row) => row.line)).toEqual([2]);
    expect(filled.issues).toEqual([{ line: 3, message: "본문: 비어 있습니다." }]);
  });

  it("실제로 병합한 파일(ExcelJS): 옆 칸으로 병합하면 종속 칸이 비어 본문만 남고, 세로 병합의 둘째 행은 본문 오류다", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("문항");
    ws.addRow(header);
    ws.addRow(["하", "본문", "", ""]);
    ws.addRow(["중", "세로 병합", "정답", ""]);
    ws.addRow(["상", "", "정답", ""]);
    ws.mergeCells("B2:C2");
    ws.mergeCells("B3:B4");
    const parsed = parseProblemLines(await readProblemLines(Buffer.from(await wb.xlsx.writeBuffer())));
    expect(parsed.rows).toMatchObject([
      { line: 2, bodyMd: "본문", answerMd: "" },
      { line: 3, bodyMd: "세로 병합", answerMd: "정답" },
    ]);
    expect(parsed.issues).toEqual([{ line: 4, message: "본문: 비어 있습니다." }]);
  });

  it("전체 범위 병합·정의된 이름이 든 문항 파일도 빠르게 읽힌다", async () => {
    const started = Date.now();
    const bytes = await tamper(await plainWorkbook([["하", "본문", "", ""]], header), { sheet1: mergeCells([FULL]), workbookAfterSheets: definedName(`'s'!$A$1:$XFD$1048576`) });
    expect(parseProblemLines(await readProblemLines(bytes)).rows).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(FAST_MS);
  });
});
