import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { assertSafeXlsx, DEFAULT_XLSX_LIMITS } from "@/lib/xlsx-guard";
import { createRangeScanner } from "@/lib/xlsx-ranges";
import { readXlsxLines } from "@/modules/courses/roster-xlsx";
import { readProblemLines } from "@/modules/problems/import-xlsx";

// 범위 폭주 방어. ExcelJS는 병합·데이터 유효성의 범위를 로드 중에 셀 단위로 펼치므로(6.5KB 파일이 힙을 고갈시키거나 40초 넘게 걸린다),
// ExcelJS에 넘기기 전에 가드가 시트 XML의 범위 속성을 훑어 막는다. 이 시험은 위험한 입력을 ExcelJS에 넘기지 않는다: 사전 검사에서 막히는지만 본다.

const sheet = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</worksheet>`;
async function zipOf(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
const status = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  return error instanceof HttpError ? error.status : error === undefined ? 200 : -1;
};
const merges = (refs: string[]) => `<mergeCells count="${refs.length}">${refs.map((ref) => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`;
const validation = (sqref: string) => `<dataValidations count="1"><dataValidation type="list" sqref="${sqref}"><formula1>"하,중,상"</formula1></dataValidation></dataValidations>`;

describe("범위 폭주 방어 (xlsx 가드)", () => {
  it.each([
    ["전체 범위 병합", merges(["A1:XFD1048576"])],
    ["전체 범위 데이터 유효성", validation("A1:XFD1048576")],
    ["여러 범위 중 하나만 큰 유효성(sqref는 공백으로 나뉜다)", validation("A1:B2 D4:XFD1048576")],
    ["300만 칸 범위", merges(["A1:C1000000"])],
    ["조건부 서식", `<conditionalFormatting sqref="A1:XFD1048576"><cfRule type="expression" priority="1"><formula>1</formula></cfRule></conditionalFormatting>`],
    ["하이퍼링크", `<hyperlinks><hyperlink ref="A1:A9999999" location="x"/></hyperlinks>`],
    ["자동 필터", `<autoFilter ref="A1:XFD1048576"/>`],
    ["dimension", `<dimension ref="A1:XFD1048576"/>`],
    ["열 정의의 끝이 엑셀 상한을 넘음", `<cols><col min="1" max="4294967295" width="9"/></cols>`],
    ["범위가 아닌 글자(엔티티로 숨긴 숫자)", merges(["A1:XFD&#49;048576"])],
    ["접두어가 붙은 요소", `<x:mergeCells><x:mergeCell ref="A1:XFD1048576"/></x:mergeCells>`],
  ])("%s는 400", async (_name, body) => {
    expect(await status(assertSafeXlsx(await zipOf({ "xl/worksheets/sheet1.xml": sheet(body) })))).toBe(400);
  });

  it("병합이 많은 파일(1행짜리 10만 개, 약 600KB)은 원소 개수 상한으로 400이고 빠르다", async () => {
    const bytes = await zipOf({ "xl/worksheets/sheet1.xml": sheet(merges(Array.from({ length: 100_000 }, () => "A1:B1"))) });
    const started = Date.now();
    expect(await status(assertSafeXlsx(bytes))).toBe(400);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("범위가 모두 상한 안이어도 펼쳐지는 칸 수의 합계가 상한을 넘으면 400", async () => {
    const refs = Array.from({ length: 5 }, () => "A1:AX1000"); // 5만 칸씩 25만 칸
    expect(await status(assertSafeXlsx(await zipOf({ "xl/worksheets/sheet1.xml": sheet(merges(refs)) })))).toBe(400);
  });

  it("둘째 시트(또는 다른 경로의 xml)에 숨겨도 막는다", async () => {
    const safe = sheet("<sheetData/>");
    expect(await status(assertSafeXlsx(await zipOf({ "xl/worksheets/sheet1.xml": safe, "xl/worksheets/sheet2.xml": sheet(merges(["A1:XFD1048576"])) })))).toBe(400);
    expect(await status(assertSafeXlsx(await zipOf({ "xl/worksheets/sheet1.xml": safe, "xl/other/hidden.xml": sheet(validation("A1:XFD1048576")) })))).toBe(400);
  });

  it("표(table) 정의의 범위도 본다", async () => {
    expect(await status(assertSafeXlsx(await zipOf({ "xl/tables/table1.xml": `<table xmlns="x" ref="A1:XFD1048576"/>` })))).toBe(400);
  });

  it("정상 범위는 통과한다: 열 전체 너비 정의·좁은 병합·유효성·선택 범위(시트 전체 선택은 정상 파일에도 흔하다)", async () => {
    const body = `<dimension ref="A1:E30"/><sheetViews><sheetView><selection sqref="A1:A1048576"/></sheetView></sheetViews><cols><col min="1" max="16384" width="9"/></cols>${merges(["A1:B2"])}${validation("A2:A100")}`;
    expect(await status(assertSafeXlsx(await zipOf({ "xl/worksheets/sheet1.xml": sheet(body) })))).toBe(200);
  });

  it("ExcelJS가 만든 실제 파일(병합·유효성 포함)은 통과하고 값은 그대로 읽힌다", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("s");
    ws.addRow([1, "김하늘"]);
    ws.addRow([2, "이도윤"]);
    ws.mergeCells("D1:E2");
    ws.getCell("B1").dataValidation = { type: "textLength", operator: "lessThan", formulae: [30] };
    const bytes = Buffer.from(await wb.xlsx.writeBuffer());
    expect(await status(assertSafeXlsx(bytes))).toBe(200);
    expect((await readXlsxLines(bytes)).map((l) => l.cells[1])).toEqual(["김하늘", "이도윤"]);
  });

  it("명단 읽기도 같은 가드를 지난다: 전체 범위 병합·유효성은 ExcelJS에 가기 전에 400", async () => {
    for (const body of [merges(["A1:XFD1048576"]), validation("A1:XFD1048576")]) {
      const error = await readXlsxLines(await zipOf({ "xl/worksheets/sheet1.xml": sheet(body) })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).status).toBe(400);
    }
  });

  it("문항 읽기도 마찬가지이고, 문항 양식에서는 병합이 있으면(좁아도) 400이다", async () => {
    const error = await readProblemLines(await zipOf({ "xl/worksheets/sheet1.xml": sheet(merges(["A1:XFD1048576"])) })).catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(400);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("문항");
    ws.addRow(["난이도", "본문", "정답", "해설"]);
    ws.addRow(["하", "본문", "", ""]);
    ws.mergeCells("B2:C2");
    const narrow = await readProblemLines(Buffer.from(await wb.xlsx.writeBuffer())).catch((e: unknown) => e);
    expect((narrow as HttpError).status).toBe(400);
    expect((narrow as HttpError).message).toContain("병합");
  });

  it("4MB 시트도 빠르게 훑는다", async () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>값 ${i}</t></is></c></row>`).join("");
    const text = sheet(`<sheetData>${rows}</sheetData>${merges(["A1:B2"])}`);
    expect(Buffer.byteLength(text)).toBeGreaterThan(3 * 1024 * 1024);
    const bytes = await zipOf({ "xl/worksheets/sheet1.xml": text });
    const started = Date.now();
    expect(await status(assertSafeXlsx(bytes, { ...DEFAULT_XLSX_LIMITS, maxEntryBytes: 4.5 * 1024 * 1024, ranges: { ...DEFAULT_XLSX_LIMITS.ranges, maxRows: 100_000 } }))).toBe(200);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("범위 스캐너: 조각 경계와 속성 모양", () => {
  const limits = DEFAULT_XLSX_LIMITS.ranges;
  const feed = (text: string, size: number, l = limits) => {
    const scanner = createRangeScanner(l);
    const bytes = Buffer.from(text, "utf8");
    for (let at = 0; at < bytes.length; at += size) scanner.write(bytes.subarray(at, at + size));
  };
  const throws = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return error instanceof HttpError && error.status === 400;
    }
    return false;
  };

  it("어떤 크기로 끊어 넣어도 요소 이름·속성 중간에서 놓치지 않는다 (속성값 안의 '>'도 포함)", () => {
    const xml = sheet(`<a foo="x>y"/><mergeCell foo="a>b" ref="A1:XFD1048576"/>`);
    for (let size = 1; size <= 40; size++) expect(throws(() => feed(xml, size)), `조각 ${size}바이트`).toBe(true);
  });

  it("끊어 넣어도 정상 요소를 두 번 세지 않는다 (원소 개수 상한 = 정확히 그 개수)", () => {
    const xml = sheet(merges(Array.from({ length: 50 }, (_, i) => `A${i + 1}:B${i + 1}`)));
    const exact = { ...limits, maxElements: 50 };
    for (let size = 1; size <= 60; size++) expect(throws(() => feed(xml, size, exact)), `조각 ${size}바이트`).toBe(false);
    expect(throws(() => feed(xml, 7, { ...exact, maxElements: 49 }))).toBe(true);
  });

  it("끝나지 않는 태그가 한도(1MB)를 넘게 이어지면 400이고 오래 걸리지 않는다", () => {
    const started = Date.now();
    expect(throws(() => feed(`<mergeCell ref="${"A1 ".repeat(500_000)}`, 64 * 1024))).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
