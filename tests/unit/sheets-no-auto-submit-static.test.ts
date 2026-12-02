import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 3단계 관문(PLAN.md): 자동 제출은 없다. 마감·시간 종료·세션 만료 어느 쪽도 draft를 submitted로 바꾸지 않는다.
// 3단계의 isOpen은 항상 열려 있어 시간 경로를 시험으로 만들 수 없으므로, 시스템이 제출 상태로 바꾸는 코드 경로 자체가 없음을 정적으로 고정한다.
// 학생이 보낸 POST submit 요청(submitEntry)만 상태를 submitted로 쓴다. 4단계가 시간 종료 처리를 더해도 이 시험이 그 경로를 막는다.

const root = join(import.meta.dirname, "..", "..");
const SUBMIT_ROUTE = "src/app/api/courses/[courseId]/entries/[entryId]/submit/route.ts";
const ENTRIES_MODULE = "src/modules/sheets/entries.ts";

const rel = (path: string) => relative(root, path).split(sep).join("/");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) ? [rel(path)] : [];
  });
}

/** 주석을 공백으로 바꾼다(글자 위치는 그대로). 문자열 안의 `//`(https://)는 건드리지 않도록 줄 앞의 `//` 주석과 블록 주석만 지운다. */
function stripComments(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  return source.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/^[ \t]*\/\/.*$/gm, blank);
}
const code = (file: string) => stripComments(readFileSync(join(root, file), "utf8"));

/** 'submitted'라는 값이 나오는 자리: 따옴표 문자열("·'·`) 또는 enum 멤버(`.submitted`). */
const SUBMITTED_VALUE = /["'`]submitted["'`]|\.submitted\b/g;
/** 읽기·타입 자리는 쓰기가 아니다: `=== "submitted"`·`!== …`·`case "submitted"`·타입의 `| "submitted"`·`"submitted" |`. */
const READ_OR_TYPE_CONTEXT = /(?:[!=]==?\s*|\bcase\s+|\|\s*)$/;
const TYPE_UNION_AFTER = /^\s*\|/;

/** 코드에서 엔트리 상태를 submitted로 쓸 수 있는 자리의 위치들(비교·타입 자리는 뺀다). */
function submittedWrites(source: string): number[] {
  return [...source.matchAll(SUBMITTED_VALUE)]
    .filter((m) => !READ_OR_TYPE_CONTEXT.test(source.slice(0, m.index)) && !TYPE_UNION_AFTER.test(source.slice(m.index! + m[0].length)))
    .map((m) => m.index!);
}
/** raw SQL: `SET` 뒤 어디서든 `status = 'submitted'`(공백·따옴표·캐스팅 변형 포함). */
const SQL_SUBMITTED_SET = /\bSET\b[\s\S]{0,500}?\bstatus\s*=\s*(?:'submitted'|"submitted"|\$\{[^}]*\})/i;
const sqlSetsSubmitted = (source: string) => SQL_SUBMITTED_SET.test(source) && /submitted/i.test(source);
/** 엔트리 표를 바꾸는 raw SQL(따옴표 친 표 이름 포함). */
const SQL_ENTRY_WRITE = /(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(?:"?public"?\.)?["`]?sheet_entries["`]?/i;

/** 함수 선언 `name`의 본문 범위[시작, 끝). 주석을 공백으로 바꾼 소스 기준이다. */
function functionRange(source: string, name: string): [number, number] | null {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const found = sf.statements.find((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === name && !!st.body);
  return found ? [found.body!.getStart(sf), found.body!.getEnd()] : null;
}

const serverFiles = [...sources(join(root, "src")), ...sources(join(root, "worker", "src"))];
const clientOnly = (file: string) => file.startsWith("src/modules/sheets/client/") || file.startsWith("src/components/");

describe("자동 제출 없음: 엔트리를 submitted로 쓰는 코드 경로", () => {
  it("submitted를 쓰는 자리는 submitEntry 본문 안의 한 곳뿐이다(entries.ts)", () => {
    const writers = serverFiles.filter((file) => !clientOnly(file) && (submittedWrites(code(file)).length > 0 || sqlSetsSubmitted(code(file))));
    expect(writers).toEqual([ENTRIES_MODULE]);
    const text = code(ENTRIES_MODULE);
    const range = functionRange(text, "submitEntry");
    expect(range, "entries.ts에 submitEntry 함수가 없다").not.toBeNull();
    const places = submittedWrites(text);
    expect(places).toHaveLength(1);
    expect(places[0] > range![0] && places[0] < range![1], "submitted 쓰기가 submitEntry 본문 밖에 있다").toBe(true);
    expect(sqlSetsSubmitted(text)).toBe(false);
  });

  it("판별력: 두 번째 쓰기·도우미 함수 안 쓰기·enum·백틱·raw SQL 변형은 위반으로 잡히고, 비교·타입 자리는 허용된다", () => {
    const wrong = (src: string) => submittedWrites(stripComments(src)).length > 0;
    expect(wrong('data: { status: "submitted" }')).toBe(true);
    expect(wrong("data: { status: 'submitted' }")).toBe(true);
    expect(wrong("data: { status: `submitted` }")).toBe(true);
    expect(wrong("data: { status: SheetEntryStatus.submitted }")).toBe(true);
    expect(wrong("const done = (s) => ({ status: `submitted` as const });")).toBe(true);
    expect(wrong('if (row.status === "submitted") throw x;')).toBe(false);
    expect(wrong('if (row.status !== "submitted") throw x;')).toBe(false);
    expect(wrong('type S = "empty" | "submitted" | "graded";')).toBe(false);
    expect(wrong('type S = "submitted" | "graded";')).toBe(false);
    expect(wrong('// status: "submitted" 설명')).toBe(false);
    const sql = (src: string) => sqlSetsSubmitted(stripComments(src));
    expect(sql("UPDATE sheet_entries SET status = 'submitted' WHERE id = 1")).toBe(true);
    expect(sql("UPDATE sheet_entries SET version = version + 1, status='submitted' WHERE id = 1")).toBe(true);
    expect(sql('UPDATE "sheet_entries" SET updated_at = now(),\n  status  =  \'submitted\'')).toBe(true);
    expect(sql("SELECT id FROM students WHERE status = 'active'")).toBe(false);
    expect(SQL_ENTRY_WRITE.test('UPDATE "sheet_entries" SET x = 1')).toBe(true);
    expect(SQL_ENTRY_WRITE.test("DELETE FROM sheet_entries")).toBe(true);
    expect(SQL_ENTRY_WRITE.test("SELECT a.id FROM entry_attachments a JOIN sheet_entries e")).toBe(false);
    // 두 번째 쓰기·도우미 함수 안 쓰기는 횟수·범위 검사가 잡는다
    const two = stripComments('export async function submitEntry() { return { status: "submitted" }; }\nexport function helper() { return { status: "submitted" }; }');
    expect(submittedWrites(two)).toHaveLength(2);
    const [from, to] = functionRange(two, "submitEntry")!;
    expect(submittedWrites(two).filter((at) => at > from && at < to)).toHaveLength(1);
  });

  it("서버의 submitEntry를 부르는 곳은 학생 제출 라우트(POST)와 시드 스크립트뿐이다(worker·시간 처리·세션 코드에서는 부르지 않는다)", () => {
    const callers = [...serverFiles, ...sources(join(root, "scripts"))].filter((file) => !clientOnly(file) && file !== ENTRIES_MODULE && /\bsubmitEntry\b/.test(code(file)));
    expect(callers.sort()).toEqual(["scripts/seed-sheets.ts", SUBMIT_ROUTE]);
    const route = code(SUBMIT_ROUTE);
    expect(route).toMatch(/export const POST\b/);
    expect(route.match(/export const (GET|PUT|PATCH|DELETE)\b/)).toBeNull();
    expect(route).toMatch(/requireStudent\(/);
  });

  it("worker는 엔트리 행을 바꾸지 않는다(읽기 전용 조회와 첨부 정리만)", () => {
    for (const file of sources(join(root, "worker", "src"))) {
      const text = code(file);
      expect(text, file).not.toMatch(/\bsheetEntry\b/);
      expect(text, file).not.toMatch(SQL_ENTRY_WRITE);
    }
  });

  it("세션·접근 시간 모듈은 엔트리를 만지지 않는다(세션 만료·마감이 상태를 바꾸는 경로가 없다)", () => {
    for (const file of serverFiles.filter((f) => f.startsWith("src/modules/auth/") || f.startsWith("src/modules/access/"))) {
      expect(code(file), file).not.toMatch(/\bsheetEntry\b|sheet_entries|submitEntry/);
    }
  });
});
