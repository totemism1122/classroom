import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

// 텍스트 파일에 NUL 바이트가 섞이면 git이 파일을 바이너리로 취급해 diff·리뷰가 막힌다.
// NUL이 필요하면 소스에는 "\0" 이스케이프로 쓴다.

const root = join(import.meta.dirname, "..", "..");
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".pdf", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".xlsx", ".docx", ".hwp", ".hwpx", ".zip", ".gz", ".tgz", ".mp4", ".webm", ".mp3", ".wasm", ".node",
]);

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter(Boolean);

describe("추적 중인 텍스트 파일에는 NUL 바이트가 없다", () => {
  it("git ls-files가 파일을 돌려준다 (검사가 비어 있지 않다)", () => {
    expect(tracked.length).toBeGreaterThan(50);
    expect(tracked).toContain("package.json");
  });

  it("NUL 바이트가 든 텍스트 파일이 없다", () => {
    const offenders = tracked
      .filter((file) => !BINARY_EXTENSIONS.has(extname(file).toLowerCase()))
      .filter((file) => readFileSync(join(root, file)).includes(0));
    expect(offenders).toEqual([]);
    // 추적 파일 전체를 읽으므로 느린 디스크·백신이 있는 Windows에서는 기본 5초를 넘길 수 있다.
  }, 60_000);
});
