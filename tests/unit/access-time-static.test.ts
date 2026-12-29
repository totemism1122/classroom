import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 3: 시간표 판정은 access.isOpen만 한다(ADR 0024). 이 정적 시험이 두 가지를 막는다.
//  1) 시간표 표(access_windows·access_overrides·manual_opens)와 학생별 연장 표(sheet_due_extensions, ADR 0027)는 src/modules/access/ 밖에서 읽지 않는다. 다른 곳이 표를 읽어 열림을 따로 계산할 수 없다.
//  2) 서버 코드(src/app/api·src/modules)는 시각·요일을 로컬 getter(getHours·getDay 등)로 읽지 않는다. 한국 시각·요일은 src/lib/time.ts로만 구한다.
// 화면(src/components)의 표시용 시계는 대상이 아니다.

const SRC = join(process.cwd(), "src");
const ACCESS_DIR = join("src", "modules", "access") + sep;
const SERVER_DIRS = [join("src", "app", "api"), join("src", "modules"), join("worker", "src")];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

// 로컬 시간대에 기대는 읽기. UTC 계열은 date·time 열을 읽는 데 쓰므로 Hours·Minutes·Day만 막는다(getUTCDate 등은 달력 계산에 쓴다).
const LOCAL_GETTER = /\.(getHours|getUTCHours|getMinutes|getUTCMinutes|getDay|getUTCDay|getDate|getMonth|getFullYear|getSeconds)\s*\(/;
// timeZone 없이 Date를 문자열로 바꾸는 호출(서버 TZ에 기대어 날짜·시각이 달라진다). 숫자 서식도 `.toLocaleString(`을 쓰지 않고 src/lib/format-number.ts의 formatNumber를 쓴다.
const LOCAL_FORMAT = /\.(toLocaleString|toLocaleDateString|toLocaleTimeString|toDateString|toTimeString)\s*\(/;
const usesLocalTime = (text: string) =>
  stripComments(text).split("\n").some((line) => LOCAL_GETTER.test(line) || (LOCAL_FORMAT.test(line) && !/timeZone/.test(line)));
// 시간표 표 접근: 델리게이트(점·괄호 접근)와 표 이름 문자열
const TABLE_ACCESS = /\.(accessWindow|accessOverride|manualOpen|sheetDueExtension)\b|\[\s*["'`](accessWindow|accessOverride|manualOpen|sheetDueExtension)["'`]\s*\]|\b(access_windows|access_overrides|manual_opens|sheet_due_extensions)\b/;

// 학생 개인 삭제(ADR 0028 3절)는 연장 행을 지운다: 시각 판정 없이 표 이름만 쓰므로 이 두 파일의 `sheet_due_extensions` 문자열은 뺀다(델리게이트는 여전히 잡는다).
const ERASURE_FILES = [join("src", "modules", "courses", "erasure.ts"), join("src", "components", "admin", "erase-student-dialog.tsx")];
const withoutErasureName = (f: { path: string; text: string }) => (ERASURE_FILES.includes(f.path) ? f.text.replace(/(?<=(?:^|\[)[ \t]*)"sheet_due_extensions"(?=\s*[,\]])|(?<=^[ \t]*)sheet_due_extensions(?=:)/gm, "") : f.text);

const files = [...sourceFiles(SRC), ...sourceFiles(join(process.cwd(), "worker", "src"))].map((path) => ({ path: relative(process.cwd(), path), text: readFileSync(path, "utf8") }));

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("시간표 판정은 access 모듈 한 곳 (절대 규칙 3)", () => {
  it("시간표 표(델리게이트·괄호 접근·표 이름)는 src/modules/access/ 안에서만 쓴다", () => {
    const offenders = files
      .filter((f) => !f.path.startsWith(ACCESS_DIR))
      .filter((f) => TABLE_ACCESS.test(stripComments(withoutErasureName(f))))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it("서버 코드는 시각·요일을 로컬 getter로 읽지 않는다(src/lib/time.ts 사용)", () => {
    const offenders = files
      .filter((f) => SERVER_DIRS.some((dir) => f.path.startsWith(dir + sep)))
      .filter((f) => usesLocalTime(f.text))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it("검사 정규식이 위반 예를 실제로 잡는다", () => {
    for (const bad of ["new Date().getMonth()", "d.getFullYear()", "d.getSeconds()", "d.getDate()", "d.getHours()", "d.getUTCDay()", "d.toLocaleDateString()", "d.toLocaleTimeString('ko-KR')", "d.toDateString()", "d.toTimeString()", "new Date(x).toLocaleString('ko-KR')", "d.toLocaleString(\"ko-KR\")", "row.createdAt.toLocaleString()", "now().toLocaleString(\"ko-KR\")", "const x = d.toLocaleString(); // Date", "n.toLocaleString('en-US')"]) {
      expect(usesLocalTime(bad), bad).toBe(true);
    }
    for (const good of ["t.getUTCDate()", "t.getUTCMonth()", "t.getUTCFullYear()", "new Date(x).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })", "formatNumber(n)"]) {
      expect(usesLocalTime(good), good).toBe(false);
    }
    for (const bad of ["db.accessWindow.findMany()", "db['accessWindow'].count()", "FROM access_windows", "JOIN manual_opens", "tx.sheetDueExtension.findMany()", "DELETE FROM sheet_due_extensions", "tx.accessOverride.delete()"]) {
      expect(TABLE_ACCESS.test(bad), bad).toBe(true);
    }
    expect(TABLE_ACCESS.test("const accessWindowRule = 1")).toBe(false);
    const inErasure = (text: string) => TABLE_ACCESS.test(withoutErasureName({ path: ERASURE_FILES[0], text }));
    for (const bad of ["SELECT until_at FROM sheet_due_extensions", 'SELECT until_at FROM "sheet_due_extensions" WHERE 1', "tx.sheetDueExtension.findMany()"]) expect(inErasure(bad), bad).toBe(true);
    for (const good of ['["sheet_due_extensions", "마감 연장"]', '  "sheet_due_extensions",', "    sheet_due_extensions: Prisma.sql``,"]) expect(inErasure(good), good).toBe(false);
  });

  it("시간표 판정 모듈이 실제로 있다(위 검사가 빈 목록으로 통과하지 않게)", () => {
    expect(files.some((f) => f.path.startsWith(ACCESS_DIR) && /\.accessWindow\b/.test(f.text))).toBe(true);
    expect(files.length).toBeGreaterThan(100);
  });
});
