import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// E2E 프록시(tests/e2e/support/https-proxy.ts)만 해석하는 x-e2e-* 시험 전용 헤더가 앱 코드(src)에 들어오지 않는다(ADR 0016).
// 앱이 이런 헤더를 읽으면 클라이언트가 접속 IP를 속일 수 있다.
const src = join(import.meta.dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : files(path);
    return /\.(ts|tsx|css|json|mjs|js)$/.test(name) ? [path] : [];
  });
}

describe("시험 전용 헤더", () => {
  it("src 어디에도 x-e2e 문자열이 없다", () => {
    const found = files(src).filter((f) => /x-e2e/i.test(readFileSync(f, "utf8")));
    expect(found).toEqual([]);
  });
});
