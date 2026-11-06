import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeStandaloneEnvFiles } from "../e2e/support/standalone-env";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("standalone 폴더의 .env 파일 정리 (실기기 확인 장치)", () => {
  it(".env와 .env.* 파일만 지우고 server.js·.next·.env.example 같은 다른 파일은 그대로 둔다", () => {
    dir = mkdtempSync(join(tmpdir(), "classroom-standalone-"));
    mkdirSync(join(dir, ".next"));
    for (const name of [".env", ".env.production", ".env.local", ".env.development.local", "server.js", ".envrc", "env.txt"]) writeFileSync(join(dir, name), "ANTHROPIC_API_KEY=sk-test-dummy\n");

    const removed = removeStandaloneEnvFiles(dir);

    expect(removed.sort()).toEqual([".env", ".env.development.local", ".env.local", ".env.production"]);
    for (const name of removed) expect(existsSync(join(dir, name)), name).toBe(false);
    for (const name of ["server.js", ".envrc", "env.txt", ".next"]) expect(existsSync(join(dir, name)), name).toBe(true);
  });

  it("지울 파일이 없어도 던지지 않는다", () => {
    dir = mkdtempSync(join(tmpdir(), "classroom-standalone-"));
    expect(removeStandaloneEnvFiles(dir)).toEqual([]);
  });
});
