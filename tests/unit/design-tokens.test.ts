import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../tailwind.config";

const root = join(import.meta.dirname, "..", "..");
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const HAS_HEX = /#[0-9a-fA-F]{3,8}\b/; // g 플래그 없이(lastIndex 상태 방지)

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx|css)$/.test(name) ? [path] : [];
  });
}

describe("디자인 토큰 (절대 규칙 11)", () => {
  const colors = config.theme.colors;

  it("colors는 토큰 키만 가진다 (extend가 아니라 교체)", () => {
    expect(Object.keys(colors).sort()).toEqual(
      ["accent", "bg", "current", "danger", "fg", "line", "success", "transparent", "warning", "white"].sort(),
    );
    expect(config.theme.extend).not.toHaveProperty("colors");
  });

  it("색 값이 ARCHITECTURE.md 6절과 같다", () => {
    const doc = readFileSync(join(root, "ARCHITECTURE.md"), "utf8");
    const section6 = doc.slice(doc.indexOf("## 6. 디자인 토큰"), doc.indexOf("## 7."));
    const docHexes = new Set((section6.match(HEX) ?? []).map((h) => h.toUpperCase()));

    const configHexes = JSON.stringify(colors).match(HEX) ?? [];
    expect(configHexes.length).toBeGreaterThan(0);
    for (const hex of configHexes) expect(docHexes).toContain(hex.toUpperCase());
    for (const hex of docHexes) expect(configHexes.map((h) => h.toUpperCase())).toContain(hex);
  });

  it("분기점은 768·1024, 터치/행 간격은 44px", () => {
    expect(config.theme.screens).toEqual({ md: "768px", lg: "1024px" });
    expect(config.theme.extend.spacing).toEqual({ touch: "44px", row: "44px" });
  });

  it("src 아래에는 hex 색이 직접 쓰이지 않는다", () => {
    const offenders = sourceFiles(join(root, "src")).filter((file) => HAS_HEX.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });
});
