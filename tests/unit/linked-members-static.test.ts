import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 2의 예외(ADR 0038): "내 묶음의 다른 행"은 `linkedMembers` 하나만 읽고, 부를 수 있는 파일을 여기에 고정한다.
// 파일을 더하려면 CLAUDE.md 규칙 2의 용도(과목 목록·바꾸기·평가 중 AI 막기·중복 세션 수·remember 발급·받기·도난 처리)에 맞아야 한다.
const ALLOWED = [
  "src/app/api/courses/[courseId]/access/route.ts",
  "src/app/api/courses/[courseId]/ai/ask/route.ts",
  "src/modules/auth/course-switch.ts",
  "src/modules/auth/duplicate-session.ts",
  "src/modules/auth/linked.ts",
  "src/modules/auth/remember.ts",
];

// 묶음 표를 직접 읽어 `linkedMembers`를 비켜 가지 못하게, 표·관계 이름을 쓰는 파일도 고정한다.
const TABLE_FILES = [
  "scripts/seed.ts",
  "src/components/admin/erase-student-dialog.tsx",
  "src/modules/auth/duplicate-session.ts",
  "src/modules/auth/linked.ts",
  "src/modules/auth/remember.ts",
  "src/modules/courses/erasure.ts",
  "src/modules/courses/link-members.ts",
  "src/modules/courses/links.ts",
];

const ROOT = join(import.meta.dirname, "..", "..");
const files = ["src", "worker/src", "scripts"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("src/generated/")),
);

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const using = (pattern: RegExp) => files.filter((f) => pattern.test(read(f))).sort();
/** 주석과 import 문을 뺀 코드 */
const body = (file: string) => read(file).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$|^import [^;]*;/gm, "");

describe("linkedMembers를 부를 수 있는 곳 (절대 규칙 2 예외, ADR 0038)", () => {
  const callers = () => using(/\blinkedMembers\b|auth\/linked["']|from "\.\/linked"/);

  it("정해 둔 파일만 linkedMembers를 가리킨다", () => {
    expect(callers()).toEqual(ALLOWED);
  });

  it("허용 파일도 부르기만 하고 다시 내보내거나 다른 이름을 붙이지 않는다", () => {
    const passedOn = callers().filter((f) => /\blinkedMembers\b(?!\()|\bas linkedMembers\b/.test(body(f)) || /\blinkedMembers as\b|export [^;=]*from ["'][^"']*linked["']/.test(read(f)));
    expect(passedOn).toEqual([]);
  });

  it("묶음 표와 관계 이름은 정해 둔 파일만 쓴다", () => {
    expect(using(/studentLinkMember|\bstudentLink\b|\blinkMembers\b|student_link/)).toEqual(TABLE_FILES);
  });
});
