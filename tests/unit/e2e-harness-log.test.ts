import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Harness } from "../e2e/support/harness";

// 이슈 #78: 재시도로 통과한 간헐 실패는 서버 쪽 증거가 첫 시도 때의 앱·프록시 출력뿐이다. 하네스가 그 출력을 끝부분(16KB)만이 아니라 전부 파일로 남긴다.
describe("E2E 하네스 서비스 출력 파일", () => {
  const dirs: string[] = [];
  afterEach(() => {
    delete process.env.E2E_LOG_DIR;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function runEcho(name: string): Promise<void> {
    const harness = new Harness();
    try {
      const proc = harness.spawn(name, process.execPath, ["-e", "console.log('첫 줄'); console.error('둘째 줄'); console.log('x'.repeat(40_000));"]);
      await proc.exited;
    } finally {
      await harness.shutdown();
    }
  }

  test("E2E_LOG_DIR이 있으면 출력 전부를 줄마다 시각을 붙여 <이름>.log에 남긴다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "classroom-e2e-log-test-"));
    dirs.push(dir);
    process.env.E2E_LOG_DIR = dir;
    await runEcho("app 서버");

    const log = readFileSync(join(dir, "app-서버.log"), "utf8");
    const lines = log.trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z /);
    expect(log).toContain(" 첫 줄");
    expect(log).toContain(" 둘째 줄");
    expect(lines.some((line) => line.endsWith("x".repeat(40_000)))).toBe(true); // 끝부분 16KB로 잘리지 않는다
  }, 30_000);

  test("E2E_LOG_DIR이 없으면 파일을 만들지 않는다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "classroom-e2e-log-test-"));
    dirs.push(dir);
    await runEcho("app");
    expect(existsSync(join(dir, "app.log"))).toBe(false);
  }, 30_000);
});
