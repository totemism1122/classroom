import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 6: Anthropic 키·SDK는 서버에만 있다. 클라이언트 번들("use client" 파일과 그것이 가져오는 src/components)에서
// @anthropic-ai/sdk와 src/modules/ai/client(키를 읽는 파일)를 가져오지 못하게 한다.
const root = join(import.meta.dirname, "..", "..");
const src = join(root, "src");

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

describe("AI 클라이언트는 서버 전용", () => {
  const files = walk(src).filter((f) => /\.(ts|tsx)$/.test(f));

  it("@anthropic-ai/sdk는 src/modules/ai/client.ts만 가져온다", () => {
    const importers = files.filter((f) => /from\s+["']@anthropic-ai\/sdk/.test(readFileSync(f, "utf8"))).map((f) => relative(root, f).split(sep).join("/"));
    expect(importers).toEqual(["src/modules/ai/client.ts"]);
  });

  it("src/components와 \"use client\" 파일은 modules/ai/client를 가져오지 않는다", () => {
    const offenders = files.filter((f) => {
      const text = readFileSync(f, "utf8");
      const clientSide = relative(src, f).split(sep)[0] === "components" || /^\s*["']use client["']/.test(text);
      return clientSide && /modules\/ai\/(client|service)["']/.test(text);
    });
    expect(offenders.map((f) => relative(root, f))).toEqual([]);
  });

  it("ANTHROPIC_API_KEY는 client.ts에서만 읽는다", () => {
    const readers = files.filter((f) => readFileSync(f, "utf8").includes("ANTHROPIC_API_KEY")).map((f) => relative(root, f).split(sep).join("/"));
    expect(readers).toEqual(["src/modules/ai/client.ts"]);
  });
});
