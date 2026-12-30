import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 2의 예외(ADR 0038): "내 묶음의 다른 행"은 `linkedMembers` 하나만 읽고, 부를 수 있는 파일을 여기에 고정한다.
// 파일을 더하려면 CLAUDE.md 규칙 2의 용도(과목 목록·바꾸기·평가 중 AI 막기·중복 세션 수·remember 발급·받기·도난 처리)에 맞아야 한다.
const ALLOWED = [
  "src/app/api/courses/[courseId]/ai/ask/route.ts",
  "src/modules/auth/course-switch.ts",
  "src/modules/auth/duplicate-session.ts",
  "src/modules/auth/linked.ts",
  "src/modules/auth/remember.ts",
];

const ROOT = join(import.meta.dirname, "..", "..");
const files = ["src", "worker/src", "scripts"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("src/generated/")),
);

describe("linkedMembers를 부를 수 있는 곳 (절대 규칙 2 예외, ADR 0038)", () => {
  it("정해 둔 파일만 linkedMembers를 가리킨다", () => {
    expect(files.filter((f) => /\blinkedMembers\b|auth\/linked["']|from "\.\/linked"/.test(readFileSync(join(ROOT, f), "utf8"))).sort()).toEqual(ALLOWED);
  });
});
