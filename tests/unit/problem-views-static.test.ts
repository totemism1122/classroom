import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 2·ADR 0018 이력 #54: 남의 열람 기록을 읽는 경로를 만들지 않는다.
// 열람 기록(problem_views)에 닿는 코드는 쓰기 서비스(views.ts)와 문항 삭제의 건수 세기(problems.ts)뿐이다.
// 4단계의 교사 집계 조회가 생기면 이 목록과 ADR을 함께 고친다(조건은 `problem: { unit: { course: { teacherId } } }`).

const root = join(import.meta.dirname, "..", "..");
const ALLOWED = [join("src", "modules", "problems", "views.ts"), join("src", "modules", "problems", "problems.ts")];
const TOUCHES = /\bproblemView\b|problem_views/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

describe("열람 기록(problem_views) 접근 (ADR 0018 이력 #54)", () => {
  const files = sourceFiles(join(root, "src")).map((file) => relative(root, file));

  it("src에서 problem_views를 만지는 파일은 허용 목록뿐이다(라우트·화면·다른 모듈에서 읽지 않는다)", () => {
    const touching = files.filter((file) => TOUCHES.test(readFileSync(join(root, file), "utf8")));
    expect(touching.sort()).toEqual([...ALLOWED].sort());
  });

  it("view 라우트는 쓰기 서비스만 부르고 problemView 모델을 직접 쓰지 않는다", () => {
    const route = join("src", "app", "api", "courses", "[courseId]", "problems", "[problemId]", "view", "route.ts");
    expect(files).toContain(route);
    const source = readFileSync(join(root, route), "utf8");
    expect(source).toContain("recordProblemView");
    expect(source).not.toMatch(/\bexport\s+const\s+(GET|PUT|PATCH|DELETE)\b/);
    expect(route.split(sep)).not.toContain("admin");
  });
});
