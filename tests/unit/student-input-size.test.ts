import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// iPad Safari는 16px 미만 입력칸에 초점이 가면 화면을 확대한다(이슈 271). 바탕 규칙(globals.css)이 16px를 주므로, 학생 화면의 입력칸이 더 작은 글자 유틸리티로 덮지 않는지 본다.
// 교사 화면(components/admin, app/admin)만 뺀 전부. 새 컴포넌트 폴더는 저절로 들어온다.
const DIRS = [
  ...readdirSync("src/components", { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "admin").map((d) => `src/components/${d.name}`),
  "src/app/(student)", // 로그인 화면 포함
  "src/app/privacy",
];
const SMALL = /\btext-(xs|sm|cell|head)\b|\btext-\[/;

// 없는 폴더를 적으면 readdirSync가 실패한다
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx")).map((f) => join(dir, f));

/** 입력 요소의 여는 태그들. `{…}` 안의 `>`는 태그의 끝이 아니다. */
function controls(source: string): string[] {
  return [...source.matchAll(/<(input|select|textarea|SteadyTextarea)\b/g)].map((m) => {
    let depth = 0;
    let end = m.index;
    for (; end < source.length; end++) {
      if (source[end] === "{") depth++;
      else if (source[end] === "}") depth--;
      else if (source[end] === ">" && depth === 0) break;
    }
    return source.slice(m.index, end);
  });
}

describe("학생 화면 입력칸의 글자 크기", () => {
  it("바탕 규칙이 16px를 준다", () => {
    expect(readFileSync("src/app/globals.css", "utf8")).toMatch(/input,\s*select,\s*textarea\s*\{\s*font-size: 1rem;/);
  });

  it("어느 입력칸도 작은 글자 유틸리티를 쓰지 않는다", () => {
    const found = DIRS.flatMap(files).flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return controls(source).flatMap((tag) => {
        // className에 쓴 상수(FIELD·INPUT 등)는 같은 파일의 선언까지 본다
        const names = tag.match(/className=\{[^}]*\}[^\n]*/)?.[0].match(/\b[A-Z][A-Z_]+\b/g) ?? [];
        const classes = [tag, ...names.map((n) => source.match(new RegExp(`const ${n} = [^\\n]*`))?.[0] ?? "")].join(" ");
        return SMALL.test(classes) ? [`${file}: ${tag.slice(0, 60)}`] : [];
      });
    });
    expect(found).toEqual([]);
    expect(DIRS.flatMap(files).flatMap((f) => controls(readFileSync(f, "utf8"))).length).toBeGreaterThan(10);
  });
});
