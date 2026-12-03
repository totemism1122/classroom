import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { PROBLEM_IMPORT_MAX_ROWS } from "./import-limits";
import { normalizeNewlines, PROBLEM_FIELD_MAX_CHARS } from "./render";
import { formatNumber } from "@/lib/format-number";

// 문항 xlsx 일괄 등록의 파서(ADR 0018 이력 #53). 순수 함수라 DB·HTTP를 모른다. 오류는 던지지 않고 시트 행 번호가 붙은 issues로 돌려준다(미리보기에서 한꺼번에 보여 주려고).
// 저장 검사는 문항 API와 같다: 필드 길이·NUL, 마크다운 검사(inspectMarkdown의 비용 상한: 중첩·표·수식·매크로 정의). 그림은 받지 않는다.
// 마크다운 검사는 주입받는다(InspectFn): 서비스(import.ts)는 worker 풀의 검사를 쓰고, 시험은 같은 스레드의 inspectMarkdown을 넘긴다. 이 파일은 풀·렌더 파이프라인을 가져오지 않는다.

export const MAX_ORDER = 10_000;

/** 마크다운 한 칸의 검사: 위반(있으면 안내)과 참조한 그림. render.ts의 inspectMarkdown과 같은 모양이다. */
export type InspectFn = (source: string) => { violation: { message: string } | null; refs: string[] };

type Key = "difficulty" | "body" | "answer" | "solution" | "order";
const LABEL: Record<Key, string> = { difficulty: "난이도", body: "본문", answer: "정답", solution: "해설", order: "순서" };
const KEY_OF_LABEL = new Map<string, Key>((Object.entries(LABEL) as [Key, string][]).map(([key, label]) => [label, key]));
const REQUIRED: readonly Key[] = ["difficulty", "body", "answer", "solution"];
const MARKDOWN_KEYS = ["body", "answer", "solution"] as const;

const DIFFICULTY_WORDS: Record<string, ProblemDifficulty> = { 하: "low", 중: "mid", 상: "high", low: "low", mid: "mid", high: "high" };

/** 글자로 읽지 않는 셀: 수식(보이는 값과 저장 값이 어긋난다), 날짜(엑셀이 `3/4`를 날짜로 바꾼다), 숫자(입력과 값이 달라진다), 참/거짓, 오류 값 */
export type UnsupportedCell = "formula" | "date" | "number" | "boolean" | "error";
export type RawCell = { text: string; unsupported?: UnsupportedCell };
/** 원본 한 줄. line은 사용자가 보는 시트 행 번호다. */
export type RawProblemLine = { line: number; cells: RawCell[] };

export type ImportRow = { line: number; difficulty: ProblemDifficulty; bodyMd: string; answerMd: string; solutionMd: string; order: number | null };
export type ImportIssue = { line: number; message: string };
export type ParsedProblemImport = { rows: ImportRow[]; issues: ImportIssue[] };

const UNSUPPORTED_MESSAGE: Record<UnsupportedCell, string> = {
  formula: "수식 셀은 받을 수 없습니다. 수식이 아니라 글자를 그대로 입력하세요.",
  date: "날짜로 바뀐 셀입니다. 칸 서식을 '텍스트'로 바꾼 뒤 다시 입력하세요.",
  error: "오류 값이 든 셀입니다. 내용을 고쳐 주세요.",
  number: "숫자로 입력된 셀입니다. 칸 서식을 '텍스트'로 바꾼 뒤 다시 입력하세요(숫자 셀은 `1.50`이 `1.5`가 되듯 입력과 달라집니다).",
  boolean: "참/거짓 값 셀입니다. 칸 서식을 '텍스트'로 바꾼 뒤 다시 입력하세요.",
};

/** 값으로 읽지 않는 셀인가. 순서 열의 숫자 셀만 읽는다(정수인지는 아래에서 본다). */
const unusable = (cell: RawCell | undefined, key: Key) => !!cell?.unsupported && !(cell.unsupported === "number" && key === "order");

const isBlank = (cell: RawCell) => cell.text.trim() === "" && !cell.unsupported;
const chars = (value: string) => [...value].length;

/** 0부터 센 열 번호 → 엑셀 열 이름(0 → A, 26 → AA) */
function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** 마크다운 한 칸의 저장 검사. 통과하면 null, 아니면 교사에게 보여 줄 이유. */
function markdownProblem(label: string, value: string, inspect: InspectFn): string | null {
  if (value.includes("\u0000")) return `${label}: 쓸 수 없는 문자가 있습니다.`;
  if (chars(value) > PROBLEM_FIELD_MAX_CHARS) return `${label}: ${formatNumber(PROBLEM_FIELD_MAX_CHARS, "en-US")}자 이하여야 합니다.`;
  const inspected = inspect(value);
  if (inspected.violation) return `${label}: ${inspected.violation.message}`;
  if (inspected.refs.length > 0) return `${label}: 일괄 등록에서는 그림을 받지 않습니다. 그림은 편집기에서 추가하세요.`;
  return null;
}

/** 머리글 줄을 읽어 항목 → 0부터 센 열 번호 표를 만든다. 문제가 있으면 issues에 더하고 null. */
function readHeader(header: RawProblemLine, issues: ImportIssue[]): Map<Key, number> | null {
  const columnOf = new Map<Key, number>();
  const before = issues.length;
  header.cells.forEach((cell, index) => {
    if (isBlank(cell)) return;
    const key = cell.unsupported ? undefined : KEY_OF_LABEL.get(cell.text.normalize("NFKC").trim());
    if (!key) {
      issues.push({ line: header.line, message: `알 수 없는 머리글(${columnName(index)}열)입니다. 양식 파일의 머리글(난이도·본문·정답·해설·순서)을 그대로 쓰세요.` });
    } else if (columnOf.has(key)) {
      issues.push({ line: header.line, message: `머리글 '${LABEL[key]}'이(가) 두 번 있습니다.` });
    } else columnOf.set(key, index);
  });
  for (const key of REQUIRED) {
    if (!columnOf.has(key)) issues.push({ line: header.line, message: `머리글에 '${LABEL[key]}' 열이 없습니다. 양식 파일의 첫 줄을 그대로 두세요.` });
  }
  return issues.length === before ? columnOf : null;
}

export function parseProblemLines(lines: RawProblemLine[], inspect: InspectFn): ParsedProblemImport {
  const rows: ImportRow[] = [];
  const issues: ImportIssue[] = [];
  const [header, ...dataLines] = lines.filter((entry) => !entry.cells.every(isBlank));
  if (!header) return { rows, issues: [{ line: 1, message: "머리글 줄이 없습니다. 양식 파일을 내려받아 첫 줄을 그대로 두고 문항을 채워 주세요." }] };
  const columnOf = readHeader(header, issues);
  if (!columnOf) return { rows, issues }; // 열을 모르면 데이터 줄의 오류는 모두 잡음이다
  const keyAt = new Map([...columnOf].map(([key, index]) => [index, key]));

  for (const [position, { line, cells }] of dataLines.entries()) {
    if (position >= PROBLEM_IMPORT_MAX_ROWS) {
      issues.push({ line, message: `한 번에 ${PROBLEM_IMPORT_MAX_ROWS}문항까지만 등록할 수 있습니다.` });
      break;
    }
    const messages: string[] = [];
    cells.forEach((cell, index) => {
      const key = keyAt.get(index);
      if (key === undefined) {
        if (!isBlank(cell)) messages.push(`머리글이 없는 ${columnName(index)}열에 값이 있습니다.`);
      } else if (unusable(cell, key)) messages.push(`${LABEL[key]}: ${UNSUPPORTED_MESSAGE[cell.unsupported!]}`);
    });
    // 수식·날짜 같은 셀은 위에서 이미 보고했으므로 값 검사에서는 빈 칸으로 본다(같은 칸을 "비어 있습니다"로 또 보고하지 않는다).
    const cellOf = (key: Key): RawCell | undefined => cells[columnOf.get(key)!];
    const textOf = (key: Key) => (unusable(cellOf(key), key) ? null : normalizeNewlines(cellOf(key)?.text ?? ""));

    const difficultyText = textOf("difficulty");
    const difficulty = difficultyText === null ? undefined : DIFFICULTY_WORDS[difficultyText.normalize("NFKC").trim().toLowerCase()];
    if (!difficulty && difficultyText !== null) messages.push("난이도: 하·중·상 중 하나여야 합니다.");

    const markdown = { body: textOf("body"), answer: textOf("answer"), solution: textOf("solution") };
    if (markdown.body !== null && markdown.body.trim() === "") messages.push("본문: 비어 있습니다.");
    for (const key of MARKDOWN_KEYS) {
      const problem = markdown[key] === null ? null : markdownProblem(LABEL[key], markdown[key], inspect);
      if (problem) messages.push(problem);
    }

    let order: number | null = null;
    const orderText = textOf("order")?.normalize("NFKC").trim() ?? "";
    if (orderText !== "") {
      const value = /^\d+$/.test(orderText) ? Number(orderText) : NaN;
      if (value >= 1 && value <= MAX_ORDER) order = value;
      else messages.push(`순서: 1~${formatNumber(MAX_ORDER, "en-US")} 사이의 정수여야 합니다(비워 두면 파일의 행 순서).`);
    }

    if (messages.length > 0) issues.push(...messages.map((message) => ({ line, message })));
    else rows.push({ line, difficulty: difficulty!, bodyMd: markdown.body!, answerMd: markdown.answer!, solutionMd: markdown.solution!, order });
  }
  return { rows, issues };
}

export type PlannedRow = ImportRow & { sort: number };

/**
 * 등록 후 순서(sort)를 정한다. 각 난이도의 기존 문항 뒤에 붙고(base = 그 난이도의 현재 최대 sort), 같은 난이도 안에서는
 * 순서 칸의 숫자가 작은 행이 앞, 같거나 비어 있으면 파일의 행 순서이며 비어 있는 칸은 숫자가 있는 행 뒤다.
 */
export function assignSorts(rows: ImportRow[], base: Record<ProblemDifficulty, number>): PlannedRow[] {
  const next = { ...base };
  const rank = (row: ImportRow) => row.order ?? MAX_ORDER + 1;
  return (["low", "mid", "high"] as const).flatMap((difficulty) =>
    rows
      .filter((row) => row.difficulty === difficulty)
      .sort((a, b) => rank(a) - rank(b) || a.line - b.line)
      .map((row) => ({ ...row, sort: ++next[difficulty] })),
  );
}
