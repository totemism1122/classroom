import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertNoClockInClientBundle, findClockInClientBundle } from "../e2e/support/client-bundle-check";

const dir = mkdtempSync(join(tmpdir(), "bundle-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("브라우저 번들 검사 (ADR 0025 4절)", () => {
  it("깨끗한 번들은 통과하고, 시계 이름이 든 파일은 위치와 함께 걸린다", () => {
    mkdirSync(join(dir, "chunks"));
    writeFileSync(join(dir, "chunks", "a.js"), "console.log('ok')");
    expect(() => assertNoClockInClientBundle(dir)).not.toThrow();
    writeFileSync(join(dir, "chunks", "b.js"), "process.env.E2E_CLOCK_FILE; '[TEST CLOCK ENABLED]'");
    const found = findClockInClientBundle(dir);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("b.js");
    expect(() => assertNoClockInClientBundle(dir)).toThrow(/시험 시계/);
  });
});
