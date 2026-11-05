import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { PROBLEM_IMPORT_MAX_ROWS } from "@/modules/problems/import-limits";
import { assignSorts, parseProblemLines as parseWith, type RawCell, type RawProblemLine } from "@/modules/problems/import-parse";
import { inspectMarkdown } from "@/modules/problems/render";
import { buildProblemTemplate, readProblemLines } from "@/modules/problems/import-xlsx";
import { MARKDOWN_LIMITS, PROBLEM_FIELD_MAX_CHARS } from "@/modules/problems/render";

// 문항 xlsx 일괄 등록 파서(이슈 #53). 파서는 순수 함수이고, 읽기는 실제 ExcelJS 파일로 본다.

const cell = (text: string, unsupported?: RawCell["unsupported"]): RawCell => (unsupported ? { text, unsupported } : { text });
const row = (line: number, ...texts: string[]): RawProblemLine => ({ line, cells: texts.map((t) => cell(t)) });
const HEADER = row(1, "난이도", "본문", "정답", "해설", "순서");
// 파서의 규칙을 같은 스레드의 inspectMarkdown으로 시험한다(서비스는 worker 풀의 검사를 주입한다: tests/db/problems-import.test.ts, ADR 0020).
const parseProblemLines = (lines: RawProblemLine[]) => parseWith(lines, inspectMarkdown);
const parse = (...lines: RawProblemLine[]) => parseProblemLines([HEADER, ...lines]);
const messages = (parsed: ReturnType<typeof parseProblemLines>) => parsed.issues.map((i) => `${i.line}:${i.message}`);

describe("문항 파서", () => {
  it("정상 행: 난이도 하·중·상(low·mid·high도), 정답·해설·순서는 비워도 된다", () => {
    const parsed = parse(row(2, "하", "본문 1", "정답 1", "해설 1", "3"), row(3, " 중 ", "본문 2", "", "", ""), row(4, "HIGH", "본문 3", "", "", ""));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toEqual([
      { line: 2, difficulty: "low", bodyMd: "본문 1", answerMd: "정답 1", solutionMd: "해설 1", order: 3 },
      { line: 3, difficulty: "mid", bodyMd: "본문 2", answerMd: "", solutionMd: "", order: null },
      { line: 4, difficulty: "high", bodyMd: "본문 3", answerMd: "", solutionMd: "", order: null },
    ]);
  });

  it("열 순서는 자유이고 순서 열은 없어도 된다", () => {
    const parsed = parseProblemLines([row(1, "본문", "해설", "정답", "난이도"), row(2, "문제", "풀이", "답", "상")]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toEqual([{ line: 2, difficulty: "high", bodyMd: "문제", answerMd: "답", solutionMd: "풀이", order: null }]);
  });

  it("빈 행은 건너뛰고 오류 줄 번호는 시트의 행 번호다", () => {
    const parsed = parse(row(2, "하", "가"), row(3, "", "", "", "", ""), row(4), row(7, "x", "나"));
    expect(parsed.rows.map((r) => r.line)).toEqual([2]);
    expect(messages(parsed)).toEqual(["7:난이도: 하·중·상 중 하나여야 합니다."]);
  });

  it("머리글보다 위의 빈 줄은 무시하고, 내용이 아무것도 없는 파일은 머리글 오류다", () => {
    expect(parseProblemLines([row(1), row(2), { ...HEADER, line: 3 }, row(4, "하", "가")]).rows).toHaveLength(1);
    expect(messages(parseProblemLines([row(1, "", "")]))).toEqual(["1:머리글 줄이 없습니다. 양식 파일을 내려받아 첫 줄을 그대로 두고 문항을 채워 주세요."]);
  });

  it("머리글만 있고 문항이 없으면 오류 없이 비어 있다", () => {
    expect(parse()).toEqual({ rows: [], issues: [] });
  });

  it("잘못된 난이도·빈 본문을 한 줄에서 함께 보고한다", () => {
    const parsed = parse(row(2, "어려움", "  ", "정답", "해설", ""));
    expect(messages(parsed)).toEqual(["2:난이도: 하·중·상 중 하나여야 합니다.", "2:본문: 비어 있습니다."]);
    expect(parsed.rows).toEqual([]);
  });

  it("열 누락: 필수 머리글이 없으면 그 사실만 보고하고 데이터 줄은 읽지 않는다", () => {
    const parsed = parseProblemLines([row(1, "난이도", "정답", "해설"), row(2, "상", "답", "풀이")]);
    expect(messages(parsed)).toEqual(["1:머리글에 '본문' 열이 없습니다. 양식 파일의 첫 줄을 그대로 두세요."]);
    expect(parsed.rows).toEqual([]);
  });

  it("알 수 없는 머리글과 중복 머리글은 오류다(데이터를 조용히 버리지 않는다)", () => {
    const unknown = parseProblemLines([row(1, "난이도", "본문", "정답", "해설", "풀이"), row(2, "상", "가", "나", "다", "라")]);
    expect(messages(unknown)).toEqual(["1:알 수 없는 머리글(E열)입니다. 양식 파일의 머리글(난이도·본문·정답·해설·순서)을 그대로 쓰세요."]);
    const twice = parseProblemLines([row(1, "난이도", "본문", "정답", "해설", "본문")]);
    expect(messages(twice)).toEqual(["1:머리글 '본문'이(가) 두 번 있습니다."]);
  });

  it("머리글이 없는 열에 값이 있으면 그 줄이 오류다", () => {
    const parsed = parse(row(2, "하", "가", "나", "다", "1", "여분"));
    expect(messages(parsed)).toEqual(["2:머리글이 없는 F열에 값이 있습니다."]);
  });

  it("수식·날짜·오류 셀은 값으로 읽지 않고 오류다(같은 칸을 '비어 있음'으로 또 보고하지 않는다)", () => {
    const parsed = parseProblemLines([
      HEADER,
      { line: 2, cells: [cell("하"), cell("", "formula"), cell("1")] },
      { line: 3, cells: [cell("중"), cell("본문"), cell("", "date")] },
      { line: 4, cells: [cell("", "error"), cell("본문")] },
    ]);
    expect(messages(parsed)).toEqual([
      "2:본문: 수식 셀은 받을 수 없습니다. 수식이 아니라 글자를 그대로 입력하세요.",
      "3:정답: 날짜로 바뀐 셀입니다. 칸 서식을 '텍스트'로 바꾼 뒤 다시 입력하세요.",
      "4:난이도: 오류 값이 든 셀입니다. 내용을 고쳐 주세요.",
    ]);
    expect(parsed.rows).toEqual([]);
  });

  it("긴 문자열: 필드 길이 상한은 글자(코드 포인트) 수이고 정확히 상한이면 통과한다", () => {
    const max = "가".repeat(PROBLEM_FIELD_MAX_CHARS);
    expect(parse(row(2, "하", max)).issues).toEqual([]);
    const parsed = parse(row(2, "하", `${max}가`, "😀".repeat(PROBLEM_FIELD_MAX_CHARS + 1), ""));
    expect(messages(parsed)).toEqual(["2:본문: 20,000자 이하여야 합니다.", "2:정답: 20,000자 이하여야 합니다."]);
  });

  it("NUL 문자는 거부한다", () => {
    expect(messages(parse(row(2, "하", "가\u0000나")))).toEqual(["2:본문: 쓸 수 없는 문자가 있습니다."]);
  });

  it("문항 API와 같은 저장 검사: 표 열 상한·수식 매크로 정의·수식 합계 상한을 행별 오류로 보고한다", () => {
    const wideTable = `|${Array.from({ length: MARKDOWN_LIMITS.maxTableColumns + 1 }, () => " a ").join("|")}|\n|${Array.from({ length: MARKDOWN_LIMITS.maxTableColumns + 1 }, () => "---").join("|")}|`;
    const parsed = parse(row(2, "하", wideTable, "$\\def\\a{x}\\a$", `$${"x".repeat(1999)}$ $${"y".repeat(1999)}$`));
    expect(messages(parsed)).toEqual([
      "2:본문: 표는 열 20개, 칸 전체 2,000개 이하여야 합니다.",
      "2:정답: 수식에서 매크로 정의는 쓸 수 없습니다.",
      "2:해설: 수식은 한 필드에 모두 3,000자 이하여야 합니다.",
    ]);
  });

  it("그림 참조(blob:)는 오류이고 편집기에서 추가하라고 안내한다. 코드 안의 blob: 글자는 참조가 아니다", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const parsed = parse(row(2, "하", `문제 ![그림](blob:${id})`), row(3, "하", "`![x](blob:" + id + ")` 는 글자일 뿐"));
    expect(messages(parsed)).toEqual(["2:본문: 일괄 등록에서는 그림을 받지 않습니다. 그림은 편집기에서 추가하세요."]);
    expect(parsed.rows.map((r) => r.line)).toEqual([3]);
  });

  it("순서는 1~10,000의 정수만 받는다(전각 숫자 허용)", () => {
    const parsed = parse(row(2, "하", "가", "", "", "１２"), row(3, "하", "나", "", "", "0"), row(4, "하", "다", "", "", "1.5"), row(5, "하", "라", "", "", "x"));
    expect(parsed.rows).toMatchObject([{ line: 2, order: 12 }]);
    expect(parsed.issues.map((i) => i.line)).toEqual([3, 4, 5]);
    expect(parsed.issues[0].message).toContain("순서: 1~10,000");
  });

  it(`문항은 ${PROBLEM_IMPORT_MAX_ROWS}개까지: 넘는 줄에서 오류를 내고 멈춘다`, () => {
    const lines = Array.from({ length: PROBLEM_IMPORT_MAX_ROWS + 5 }, (_, i) => row(i + 2, "하", `문항 ${i}`));
    const parsed = parse(...lines);
    expect(parsed.rows).toHaveLength(PROBLEM_IMPORT_MAX_ROWS);
    expect(messages(parsed)).toEqual([`${PROBLEM_IMPORT_MAX_ROWS + 2}:한 번에 ${PROBLEM_IMPORT_MAX_ROWS}문항까지만 등록할 수 있습니다.`]);
  });

  it("들여쓰기가 뜻을 가지므로 본문 앞뒤 공백은 다듬지 않는다", () => {
    expect(parse(row(2, "하", "    코드 블록\n")).rows[0].bodyMd).toBe("    코드 블록\n");
  });
});

describe("등록 순서(assignSorts)", () => {
  const base = { low: 2, mid: 0, high: 5 };
  const r = (line: number, difficulty: "low" | "mid" | "high", order: number | null) => ({ line, difficulty, bodyMd: "b", answerMd: "", solutionMd: "", order });

  it("각 난이도의 기존 문항 뒤에 붙고, 순서 숫자가 작은 행이 앞, 비어 있으면 숫자가 있는 행 뒤에서 행 순서를 따른다", () => {
    const planned = assignSorts([r(2, "low", null), r(3, "low", 2), r(4, "low", 1), r(5, "mid", null), r(6, "low", null), r(7, "high", 1), r(8, "low", 2)], base);
    const sortOf = (line: number) => planned.find((p) => p.line === line)!.sort;
    expect([4, 3, 8, 2, 6].map(sortOf)).toEqual([3, 4, 5, 6, 7]);
    expect(sortOf(5)).toBe(1);
    expect(sortOf(7)).toBe(6);
  });

  it("입력 배열을 바꾸지 않는다", () => {
    const rows = [r(2, "low", 2), r(3, "low", 1)];
    assignSorts(rows, base);
    expect(rows.map((x) => x.line)).toEqual([2, 3]);
  });
});

async function sheetBytes(fill: (ws: ExcelJS.Worksheet) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  fill(wb.addWorksheet("s"));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("xlsx 읽기", () => {
  it("양식 파일을 그대로 읽으면 예시 문항이 오류 없이 들어온다 (양식과 파서가 어긋나지 않는다)", async () => {
    const parsed = parseProblemLines(await readProblemLines(await buildProblemTemplate()));
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows.map((r) => [r.difficulty, r.order])).toEqual([["low", 1], ["mid", 1], ["high", 1]]);
    expect(parsed.rows[1].bodyMd).toContain("| $x$ | 1 | 2 | 3 |"); // 칸 안의 줄바꿈이 살아 있다
  });

  it("양식의 둘째 시트(안내)는 읽지 않는다", async () => {
    const lines = await readProblemLines(await buildProblemTemplate());
    expect(lines.map((l) => l.line)).toEqual([1, 2, 3, 4]);
  });

  it("실제 수식·날짜·숫자·참거짓 셀은 오류이고, 숫자 셀은 순서 열에서만 읽는다(정수만)", async () => {
    const bytes = await sheetBytes((ws) => {
      ws.addRow(["난이도", "본문", "정답", "해설", "순서"]);
      ws.addRow(["하", { formula: "1+1", result: 2 }, "a", "b", 1]);
      ws.addRow(["중", "본문", new Date(Date.UTC(2026, 2, 4)), "b", 2]);
      ws.addRow(["상", "본문", 5, "b", 3]);
      ws.addRow(["상", "본문", "a", true, 1.5]);
      ws.addRow(["상", "정상", "a", "b", 4]);
    });
    const parsed = parseProblemLines(await readProblemLines(bytes));
    expect(messages(parsed)).toEqual([
      expect.stringContaining("2:본문: 수식 셀은 받을 수 없습니다."),
      expect.stringContaining("3:정답: 날짜로 바뀐 셀입니다. 칸 서식을 '텍스트'로"),
      expect.stringContaining("4:정답: 숫자로 입력된 셀입니다. 칸 서식을 '텍스트'로"),
      expect.stringContaining("5:해설: 참/거짓 값 셀입니다. 칸 서식을 '텍스트'로"),
      "5:순서: 1~10,000 사이의 정수여야 합니다(비워 두면 파일의 행 순서).",
    ]);
    expect(parsed.rows).toMatchObject([{ line: 6, answerMd: "a", order: 4 }]);
  });

  it("셀 안의 \\r·\\r\\n 줄바꿈은 \\n으로 바꿔 검사하고 저장한다 (마크다운 파서는 \\r 단독도 줄 끝으로 친다)", () => {
    expect(parse(row(2, "하", "첫 줄\r둘째 줄\r\n셋째 줄\n넷째 줄", "가\r나")).rows[0]).toMatchObject({ bodyMd: "첫 줄\n둘째 줄\n셋째 줄\n넷째 줄", answerMd: "가\n나" });
  });

  it("서식 있는 글(rich text)은 글자만 읽는다", async () => {
    const bytes = await sheetBytes((ws) => {
      ws.addRow(["난이도", "본문", "정답", "해설"]);
      ws.addRow(["하", { richText: [{ text: "굵은 ", font: { bold: true } }, { text: "글" }] }, "", ""]);
    });
    expect(parseProblemLines(await readProblemLines(bytes)).rows[0].bodyMd).toBe("굵은 글");
  });

  it("xlsx가 아닌 바이트·열이 너무 많은 시트는 400", async () => {
    const notXlsx = await readProblemLines(new TextEncoder().encode("난이도\t본문")).catch((e: unknown) => e);
    expect(notXlsx).toBeInstanceOf(HttpError);
    expect((notXlsx as HttpError).status).toBe(400);
    const wide = await sheetBytes((ws) => ws.addRow(Array.from({ length: 31 }, (_, i) => `c${i}`)));
    const error = await readProblemLines(wide).catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(400);
  });
});
