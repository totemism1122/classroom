import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0029(사용자 결정): 학생이 어느 문항을 언제 얼마나 봤는지는 저장하지 않는다. 열람 기록의 표·경로·전송 코드가 다시 생기지 않는지 본다.

const root = join(import.meta.dirname, "..", "..");
// Teacher·Student·LibraryProblemView(화면에 내려주는 문항 모양)는 열람 기록이 아니다: 앞에 다른 글자가 붙은 이름은 보지 않는다.
const FORBIDDEN = /(?<![A-Za-z])(problem_?views?\b|recordProblemView\b|dwell_?ms\b)/i;
const forbiddenIn = (source: string) => FORBIDDEN.test(source);

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" || name === "node_modules" || name === "dist" ? [] : filesUnder(path);
    return /\.(ts|tsx|js|jsx|mjs|cjs|prisma)$/.test(name) ? [path] : [];
  });
}

describe("문항 열람 기록은 저장하지 않는다 (ADR 0029)", () => {
  const files = [...["src", "scripts", "worker"].flatMap((dir) => filesUnder(join(root, dir))), join(root, "prisma", "schema.prisma")];

  it("검사기 자체: 모델·표·전송 코드는 잡고 문항 화면 모양의 타입 이름은 놔둔다", () => {
    for (const bad of ["db.problemView.create", "model ProblemView {", '@@map("problem_views")', "recordProblemView()", "{ dwellMs: 1 }"]) {
      expect(forbiddenIn(bad), bad).toBe(true);
    }
    for (const fine of ["StudentProblemView", "TeacherProblemView[]", "LibraryProblemView"]) expect(forbiddenIn(fine), fine).toBe(false);
  });

  it("앱·스크립트·worker·스키마에 열람 기록의 흔적이 없다", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((file) => forbiddenIn(readFileSync(file, "utf8"))).map((file) => relative(root, file))).toEqual([]);
  });

  it("학생의 소단원·문항 API는 읽기(GET)뿐이고 view 경로가 없다", () => {
    const base = join(root, "src", "app", "api", "courses", "[courseId]");
    const routes = ["units", "problems"].flatMap((dir) => filesUnder(join(base, dir))).filter((file) => file.endsWith("route.ts"));
    expect(routes.length).toBeGreaterThanOrEqual(4);
    for (const route of routes) {
      expect(readFileSync(route, "utf8"), relative(root, route)).not.toMatch(/\bexport\b[^\n=({]*\b(POST|PUT|PATCH|DELETE)\b/);
    }
    expect(existsSync(join(base, "problems", "[problemId]", "view"))).toBe(false);
  });
});
