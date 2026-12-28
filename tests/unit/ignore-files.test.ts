import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 서버의 저장소 폴더에 놓일 수 있는 비밀키·백업·인증서가 커밋되거나 빌드 단계 이미지(classroom-migrate)에 들어가지 않게 한다(이슈 183).
// .gitignore의 패턴은 모든 깊이에, .dockerignore의 패턴은 루트에만 걸리므로 후자는 `**/`가 필요하다.
const lines = (name: string) => readFileSync(join(import.meta.dirname, "..", "..", name), "utf8").split(/\r?\n/);

describe("무시 목록", () => {
  it.each(["*.age", "*backup-key*"])(".gitignore에 %s가 있다", (pattern) => {
    expect(lines(".gitignore")).toContain(pattern);
  });

  it.each(["**/*.age", "**/*backup-key*", "**/*.crt", "**/.DS_Store", "e2e-logs", "scripts/ai-cost/results"])(".dockerignore에 %s가 있다", (pattern) => {
    expect(lines(".dockerignore")).toContain(pattern);
  });
});
