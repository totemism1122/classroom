import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// WebKit(iOS Safari·macOS)은 꾸민 <select>의 작성자 min-height를 덮어쓴다(iOS 29px, macOS 18px).
// 그래서 min-h-touch만으로는 실제 iPad에서 44px이 안 나오고, 명시한 height만 지켜진다(이슈 #100).
// 모든 <select>는 admin/ui.ts의 SELECT 상수를 쓰거나 h-touch 클래스를 직접 가져야 한다.
const srcRoot = join(import.meta.dirname, "..", "..", "src");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsxFiles(path);
    return name.endsWith(".tsx") ? [path] : [];
  });
}

/** `<select` 여는 태그 전체(중괄호 안의 >는 건너뛴다) */
function selectTags(source: string): string[] {
  const tags: string[] = [];
  for (let at = source.indexOf("<select"); at !== -1; at = source.indexOf("<select", at + 1)) {
    let depth = 0;
    let end = at;
    for (; end < source.length; end++) {
      const ch = source[end];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (ch === ">" && depth === 0) break;
    }
    tags.push(source.slice(at, end + 1));
  }
  return tags;
}

describe("select 터치 높이 (WebKit min-height 덮어쓰기)", () => {
  it("모든 <select>가 SELECT 상수 또는 h-touch를 쓴다", () => {
    const bad: string[] = [];
    let total = 0;
    for (const file of tsxFiles(srcRoot)) {
      for (const tag of selectTags(readFileSync(file, "utf8"))) {
        total++;
        if (!/\bSELECT\b|\bh-touch\b/.test(tag)) bad.push(`${relative(srcRoot, file)}: ${tag.slice(0, 80).replace(/\s+/g, " ")}`);
      }
    }
    expect(total).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});
