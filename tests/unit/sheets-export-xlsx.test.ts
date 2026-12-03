import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { defaultTeacherColumns, exportColumns, type ExportData, type ExportRow, type ExportStudent } from "@/modules/sheets/export-data";
import { assertExportSize, buildExportXlsx, sheetNameFor, startsLikeFormula } from "@/modules/sheets/export-xlsx";
import type { SheetColumn, TemplateSchema } from "@/modules/sheets/types";

// xlsx 만들기(이슈 112, ADR 0022 2절 '이슈 112' 판단): 만든 파일을 ExcelJS로 다시 읽어 값·주석·상태 문구를 확인한다.

const COLUMNS: SheetColumn[] = [
  { key: "t", label: "글", type: "text" },
  { key: "l", label: "긴 글", type: "long_text" },
  { key: "n", label: "숫자", type: "number" },
  { key: "d", label: "날짜", type: "date" },
  { key: "s", label: "선택", type: "select", options: ["가", "나"] },
  { key: "c", label: "체크", type: "checkbox" },
  { key: "p", label: "사진", type: "image" },
  { key: "r", label: "문항", type: "problem_ref" },
  { key: "op", label: "의견", type: "long_text", teacherOnly: true },
];

const row = (over: Partial<ExportRow> = {}): ExportRow => ({ rowId: null, label: 1, cells: {}, teacher: {}, notes: {}, images: {}, ...over });
const student = (over: Partial<ExportStudent> = {}): ExportStudent => ({ studentId: "s1", entryId: null, version: 0, number: 1, name: "김가나", status: "제출", score: null, lastSavedAt: null, submittedAt: null, rows: [row()], ...over });
const data = (over: Partial<ExportData> = {}): ExportData => ({
  courseLabel: "수학 1학년 1반",
  templateTitle: "수행평가",
  observation: false,
  sheetName: undefined,
  options: { layout: "single", teacherColumns: true, hidden: false },
  columns: COLUMNS,
  students: [student()],
  ...over,
});

async function read(bytes: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as never);
  return workbook;
}
const headerOf = (sheet: ExcelJS.Worksheet) => (sheet.getRow(1).values as unknown[]).slice(1);

describe("유형별 셀", () => {
  it("text·long_text(줄바꿈 유지)·number·date·select·checkbox·image·problem_ref를 그 모양으로 쓴다", async () => {
    const wb = await read(
      await buildExportXlsx(
        data({
          students: [
            student({
              rows: [
                row({
                  cells: { t: "안녕", l: "첫 줄\n둘째 줄", n: 3.5, d: "2026-03-02", s: "나", c: true, r: { id: "x", state: "open", summary: "다항식 · 하 · 문제" } },
                  teacher: { op: "잘함" },
                  images: { p: [{ name: "사진.jpg", path: "01_1_p_1.jpg", storageKey: "k" }, { name: "b.png", path: "01_1_p_2.png", storageKey: "k2" }] },
                }),
                row({ label: 2, cells: { n: 0, c: false, r: { id: "y", state: "hidden", summary: "비공개 문항 요약" } } }),
                row({ label: "삭제된 행", teacher: { op: "남은 의견" } }),
              ],
            }),
          ],
        }),
      ),
    );
    const sheet = wb.getWorksheet("수행평가")!;
    expect(headerOf(sheet)).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "글", "긴 글", "숫자", "날짜", "선택", "체크", "사진", "문항", "의견"]);
    const r = sheet.getRow(2);
    expect(r.getCell("H").value).toBe("안녕");
    expect(r.getCell("I").value).toBe("첫 줄\n둘째 줄");
    expect(r.getCell("I").alignment?.wrapText).toBe(true);
    expect(r.getCell("J").value).toBe(3.5);
    expect(r.getCell("K").value).toEqual(new Date(Date.UTC(2026, 2, 2)));
    expect(r.getCell("K").numFmt).toBe("yyyy-mm-dd");
    expect(r.getCell("L").value).toBe("나");
    expect(r.getCell("M").value).toBe("O");
    expect(r.getCell("N").value).toBe("사진.jpg → 01_1_p_1.jpg\nb.png → 01_1_p_2.png");
    expect(r.getCell("O").value).toBe("다항식 · 하 · 문제");
    expect(r.getCell("P").value).toBe("잘함");
    const second = sheet.getRow(3);
    expect(second.getCell("G").value).toBe(2);
    expect(second.getCell("J").value).toBe(0);
    expect(second.getCell("M").value).toBeNull(); // 체크 안 함은 빈칸
    expect(second.getCell("O").value).toBe("비공개 문항 요약 [비공개 문항]");
    const removed = sheet.getRow(4);
    expect(removed.getCell("G").value).toBe("삭제된 행");
    expect(removed.getCell("P").value).toBe("남은 의견");
    expect(removed.getCell("B").value).toBe("김가나"); // 번호·이름은 묶음의 모든 줄에
  });

  it("삭제된 문항은 저장된 요약과 [삭제된 문항], 요약이 없으면 표시만", async () => {
    const wb = await read(
      await buildExportXlsx(data({ students: [student({ rows: [row({ cells: { r: { id: "x", state: "deleted", summary: "옛 요약" } } }), row({ label: 2, cells: { r: { id: "y", state: "deleted" } } })] })] })),
    );
    const sheet = wb.getWorksheet("수행평가")!;
    expect(sheet.getRow(2).getCell("O").value).toBe("옛 요약 [삭제된 문항]");
    expect(sheet.getRow(3).getCell("O").value).toBe("[삭제된 문항]");
  });

  it("형식이 깨진 옛 날짜 값은 글자로 남긴다", async () => {
    const wb = await read(await buildExportXlsx(data({ students: [student({ rows: [row({ cells: { d: "3월 2일" } })] })] })));
    expect(wb.getWorksheet("수행평가")!.getRow(2).getCell("K").value).toBe("3월 2일");
  });
});

describe("셀 메모는 셀 주석", () => {
  it("메모가 있는 셀에만 주석이 붙고 값은 그대로다", async () => {
    const wb = await read(await buildExportXlsx(data({ students: [student({ rows: [row({ cells: { t: "안녕" }, notes: { t: "표현이 좋아요", p: "사진이 흐려요" } })] })] })));
    const sheet = wb.getWorksheet("수행평가")!;
    const note = (addr: string) => {
      const value = sheet.getCell(addr).note as string | { texts: { text: string }[] } | undefined;
      return typeof value === "object" ? value.texts.map((t) => t.text).join("") : value;
    };
    expect(note("H2")).toBe("표현이 좋아요");
    expect(note("N2")).toBe("사진이 흐려요");
    expect(note("I2")).toBeUndefined();
    expect(sheet.getCell("H2").value).toBe("안녕");
  });
});

describe("상태 열과 시각", () => {
  it("일반 표: 상태 문구(이동·비활성 표시 포함)와 마지막 저장·제출 시각·총점은 묶음의 첫 줄에만", async () => {
    const wb = await read(
      await buildExportXlsx(
        data({
          students: [
            student({ status: "미제출(임시저장)", lastSavedAt: "2026-12-01 09:05", rows: [row(), row({ label: 2 })] }),
            student({ number: 2, name: "이동생", status: "제출 (다른 강좌로 이동)", score: 7.5, lastSavedAt: "2026-12-01 10:00", submittedAt: "2026-12-01 10:30" }),
            student({ number: 3, name: null, status: "채점 완료 (비활성)", score: 9 }),
            student({ number: 4, name: "미작성생", status: "미작성", rows: [row({ label: "" })] }),
          ],
        }),
      ),
    );
    const sheet = wb.getWorksheet("수행평가")!;
    expect(sheet.getRow(2).getCell("C").value).toBe("미제출(임시저장)");
    expect(sheet.getRow(2).getCell("D").value).toBe("2026-12-01 09:05");
    expect(sheet.getRow(3).getCell("C").value).toBe("미제출(임시저장)");
    expect(sheet.getRow(3).getCell("D").value).toBeNull();
    expect(sheet.getRow(4).getCell("C").value).toBe("제출 (다른 강좌로 이동)");
    expect(sheet.getRow(4).getCell("E").value).toBe("2026-12-01 10:30");
    expect(sheet.getRow(4).getCell("F").value).toBe(7.5);
    expect(sheet.getRow(5).getCell("C").value).toBe("채점 완료 (비활성)");
    expect(sheet.getRow(5).getCell("B").value).toBeNull();
    expect(sheet.getRow(6).getCell("C").value).toBe("미작성");
  });

  it("관찰기록 표: 제출 시각 열이 '기록 확정 시각'이고 상태는 기록 없음·기록 중·기록 완료", async () => {
    const wb = await read(
      await buildExportXlsx(
        data({
          observation: true,
          columns: [COLUMNS[8]],
          students: [student({ status: "기록 완료", submittedAt: "2026-12-01 11:00" }), student({ number: 2, status: "기록 중" }), student({ number: 3, status: "기록 없음" })],
        }),
      ),
    );
    const sheet = wb.getWorksheet("수행평가")!;
    expect(headerOf(sheet)).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "기록 확정 시각", "총점", "행", "의견"]);
    expect([2, 3, 4].map((i) => sheet.getRow(i).getCell("C").value)).toEqual(["기록 완료", "기록 중", "기록 없음"]);
    expect(sheet.getRow(2).getCell("E").value).toBe("2026-12-01 11:00");
  });
});

describe("열 선택", () => {
  const schema: TemplateSchema = {
    version: 1,
    mode: "assessment",
    layout: "rows",
    rowMode: "fixed",
    rowCount: 1,
    columns: [
      { key: "a", label: "가", type: "text" },
      { key: "gone", label: "옛", type: "text", hidden: true },
      { key: "op", label: "의견", type: "text", teacherOnly: true },
      { key: "oldop", label: "옛 의견", type: "text", teacherOnly: true, hidden: true },
    ],
  };
  const keys = (teacherColumns: boolean, hidden: boolean) => exportColumns(schema, { teacherColumns, hidden }).map((c) => c.key);

  it("교사 열 포함/제외와 숨긴 열 포함/제외", () => {
    expect(keys(false, false)).toEqual(["a"]);
    expect(keys(true, false)).toEqual(["a", "op"]);
    expect(keys(false, true)).toEqual(["a", "gone"]);
    expect(keys(true, true)).toEqual(["a", "gone", "op", "oldop"]);
  });

  it("숨긴 열은 머리글에 (삭제된 열)이 붙고, 교사 열을 뺀 파일에는 총점 열도 없다", async () => {
    const hiddenHead = await read(await buildExportXlsx(data({ columns: exportColumns(schema, { teacherColumns: false, hidden: true }), options: { layout: "single", teacherColumns: false, hidden: true } })));
    expect(headerOf(hiddenHead.getWorksheet("수행평가")!)).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "행", "가", "옛 (삭제된 열)"]);
  });

  it("교사 열 기본값: 스키마 설정, 없으면 포함", () => {
    expect(defaultTeacherColumns({ ...schema, export: { includeTeacherColumns: true } })).toBe(true);
    expect(defaultTeacherColumns({ ...schema, export: { includeTeacherColumns: false } })).toBe(false);
    expect(defaultTeacherColumns(schema)).toBe(true);
    expect(defaultTeacherColumns({ ...schema, columns: [{ key: "o", label: "관찰", type: "text", teacherOnly: true }] })).toBe(true);
  });
});

describe("수식 주입 방지", () => {
  it("=+-@ 탭 CR로 시작하는 문자열은 값은 그대로 두고 텍스트 서식으로 둔다(문자열 셀, 수식 셀 없음)", async () => {
    const cases = ["=SUM(A1)", "+1", "-1+1", "@x", "\t탭", "\r개행"];
    const wb = await read(
      await buildExportXlsx(
        data({
          columns: [COLUMNS[0], COLUMNS[4], { ...COLUMNS[8], label: "=악성 머리글" }],
          students: [student({ name: "=이름", rows: cases.map((text, i) => row({ label: i + 1, cells: { t: text, s: text }, teacher: { "op": text } })) })],
        }),
      ),
    );
    const sheet = wb.getWorksheet("수행평가")!;
    cases.forEach((text, i) => {
      for (const col of ["H", "I", "J"]) {
        const cell = sheet.getRow(i + 2).getCell(col);
        expect(cell.value).toBe(text.replace("\r", "\n")); // xml을 지나며 CR이 LF로 정규화된다
        expect(cell.type).toBe(ExcelJS.ValueType.String);
        expect(cell.numFmt).toBe("@");
      }
    });
    expect(sheet.getRow(2).getCell("B").value).toBe("=이름");
    expect(sheet.getRow(1).getCell("J").value).toBe("=악성 머리글");
    // 수식 셀이 하나도 없다
    sheet.eachRow((r) => r.eachCell((c) => expect(c.type).not.toBe(ExcelJS.ValueType.Formula)));
  });

  it("사진 이름과 문항 요약도 막고, 숫자 셀은 그대로 둔다", async () => {
    const wb = await read(
      await buildExportXlsx(
        data({
          columns: [COLUMNS[2], COLUMNS[6], COLUMNS[7]],
          students: [student({ rows: [row({ cells: { n: -5, r: { id: "x", state: "open", summary: "=1+1" } }, images: { p: [{ name: "=evil.jpg", path: "01_1_p_1.jpg", storageKey: "k" }] } })] })],
        }),
      ),
    );
    const r = wb.getWorksheet("수행평가")!.getRow(2);
    expect(r.getCell("H").value).toBe(-5);
    expect(r.getCell("I").value).toBe("=evil.jpg → 01_1_p_1.jpg");
    expect(r.getCell("J").value).toBe("=1+1");
  });

  it("startsLikeFormula는 그 밖의 글자로 시작하면 거짓", () => {
    expect(["=a", "+1", "-1", "@x", "\tx", "\rx"].every(startsLikeFormula)).toBe(true);
    expect(["가나", "1+1", ""].some(startsLikeFormula)).toBe(false);
  });

  it("엑셀이 못 받는 제어 문자가 들어 있어도 파일이 열린다", async () => {
    const wb = await read(await buildExportXlsx(data({ students: [student({ rows: [row({ cells: { t: "a\u0001b\u0008c" } })] })] })));
    expect(String(wb.getWorksheet("수행평가")!.getRow(2).getCell("H").value)).toContain("a");
  });
});

describe("시트 이름", () => {
  it("single은 schema.export.sheetName, 없으면 템플릿 제목", async () => {
    expect((await read(await buildExportXlsx(data({ sheetName: "내 시트" })))).worksheets.map((s) => s.name)).toEqual(["내 시트"]);
    expect((await read(await buildExportXlsx(data()))).worksheets.map((s) => s.name)).toEqual(["수행평가"]);
  });

  it("perStudent는 학생마다 시트 한 장(<번호>번 <이름>, 이름 없으면 번호만, 번호가 겹치면 (2))이고 각 시트에 그 학생의 줄만 있다", async () => {
    const wb = await read(
      await buildExportXlsx(
        data({
          options: { layout: "perStudent", teacherColumns: true, hidden: false },
          students: [student({ studentId: "s1", entryId: null, version: 0, number: 1, name: "김가나" }), student({ number: 2, name: null }), student({ studentId: "s1", entryId: null, version: 0, number: 1, name: "김가나", status: "제출 (다른 강좌로 이동)" })],
        }),
      ),
    );
    expect(wb.worksheets.map((s) => s.name)).toEqual(["1번 김가나", "2번", "1번 김가나 (2)"]);
    expect(wb.worksheets.map((s) => s.rowCount)).toEqual([2, 2, 2]);
    expect(wb.worksheets[2].getRow(2).getCell("C").value).toBe("제출 (다른 강좌로 이동)");
  });

  it("31자로 자른 끝이 따옴표나 공백이어도 시트가 만들어진다(제목 = 가×30 + ' + 나나)", async () => {
    const title = `${"가".repeat(30)}'나나`;
    const wb = await read(await buildExportXlsx(data({ templateTitle: title })));
    expect(wb.worksheets.map((s) => s.name)).toEqual(["가".repeat(30)]);
    const used = new Set<string>();
    expect(sheetNameFor("''", used)).toBe("시트");
    expect(sheetNameFor(`${"가".repeat(29)} '나`, used)).toBe("가".repeat(29));
    expect(sheetNameFor(`${"가".repeat(29)} '나`, used)).toBe(`${"가".repeat(27)} (2)`); // 접미사도 31자 안에서
    expect(sheetNameFor("a￾b", used)).toBe("ab");
  });

  it("학생이 없으면 perStudent도 빈 시트 한 장", async () => {
    const wb = await read(await buildExportXlsx(data({ options: { layout: "perStudent", teacherColumns: true, hidden: false }, students: [] })));
    expect(wb.worksheets.map((s) => s.name)).toEqual(["수행평가"]);
    expect(wb.worksheets[0].rowCount).toBe(1);
  });

  it("금지문자·앞뒤 따옴표·31자·빈 이름·History·대소문자 무시 중복을 처리한다", () => {
    const used = new Set<string>();
    expect(sheetNameFor("a:b\\c/d?e*f[g]h", used)).toBe("a_b_c_d_e_f_g_h");
    expect(sheetNameFor("'따옴표'", used)).toBe("따옴표");
    expect(sheetNameFor("   ", used)).toBe("시트");
    expect(sheetNameFor("history", used)).toBe("History_");
    const long = "가".repeat(40);
    expect(sheetNameFor(long, used)).toHaveLength(31);
    expect(sheetNameFor(long, used)).toHaveLength(31); // 중복: 접미사를 31자 안에서
    expect(sheetNameFor(long, used).endsWith(" (3)")).toBe(true);
    expect(sheetNameFor("ABC", used)).toBe("ABC");
    expect(sheetNameFor("abc", used)).toBe("abc (2)");
    expect(sheetNameFor("😀".repeat(20), new Set())).toHaveLength(30); // 서로게이트 쌍을 가르지 않는다(UTF-16 31 이하)
  });
});

describe("크기 상한", () => {
  const big = (students: number, over: Partial<ExportData["options"]> = {}) =>
    data({ options: { layout: "single", teacherColumns: true, hidden: false, ...over }, students: Array.from({ length: students }, (_, i) => student({ number: i + 1 })) });

  it("출력 셀(줄 × 열)이 상한을 넘으면 만들기 전에 413 export_too_large, 안내는 줄일 수 있는 옵션만", () => {
    const cells = 7 + COLUMNS.length; // 앞 열 7(총점 포함) + 열
    expect(() => assertExportSize(big(Math.floor(200_000 / cells)))).not.toThrow();
    const over = big(Math.floor(200_000 / cells) + 1);
    const failure = (() => { try { assertExportSize(over); } catch (e) { return e as { status: number; code: string; message: string }; } })();
    expect(failure).toMatchObject({ status: 413, code: "export_too_large", message: "내용이 많아 한 번에 내보낼 수 없습니다. 교사 열을 빼고 다시 시도해 주세요." });
    expect(() => assertExportSize({ ...over, options: { layout: "perStudent", teacherColumns: true, hidden: true } })).toThrowError(/삭제한 열이나 교사 열을 빼고/);
    expect(() => assertExportSize(big(20_000, { teacherColumns: false }))).toThrowError("내용이 많아 한 번에 내보낼 수 없습니다.");
  });
});
