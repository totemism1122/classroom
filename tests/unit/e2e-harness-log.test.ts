import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Harness } from "../e2e/support/harness";

const root = join(import.meta.dirname, "..", "..");

// 이슈 #78: 재시도로 통과한 간헐 실패는 서버 쪽 증거가 첫 시도 때의 앱·프록시 출력뿐이다. 하네스가 그 출력을 끝부분(16KB)만이 아니라 전부 파일로 남긴다.
describe("E2E 하네스 서비스 출력 파일", () => {
  const dirs: string[] = [];
  afterEach(() => {
    delete process.env.E2E_LOG_DIR;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "classroom-e2e-log-test-"));
    dirs.push(dir);
    return dir;
  };

  // 프로세스를 끝까지 돌린다. 출력이 모두 읽힌 close까지 기다린다(exit는 파이프가 비기 전에 올 수 있다).
  async function run(script: string, beforeSpawn?: () => void): Promise<void> {
    const harness = new Harness();
    try {
      beforeSpawn?.();
      const proc = harness.spawn("app 서버", process.execPath, ["-e", script]);
      await new Promise<void>((resolve) => proc.child.on("close", () => resolve()));
    } finally {
      await harness.shutdown();
    }
  }

  test("E2E_LOG_DIR이 있으면 출력 전부를 줄마다 시각을 붙여 <이름>.log에 남긴다", async () => {
    const dir = tempDir();
    process.env.E2E_LOG_DIR = dir;
    await run("console.log('첫 줄'); console.error('둘째 줄'); console.log('x'.repeat(40_000));");

    const log = readFileSync(join(dir, "app-서버.log"), "utf8");
    const lines = log.trim().split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z /);
    expect(log).toContain(" 첫 줄");
    expect(log).toContain(" 둘째 줄");
    expect(lines.some((line) => line.endsWith("x".repeat(40_000)))).toBe(true); // 끝부분 16KB로 잘리지 않는다
  }, 30_000);

  test("조각으로 나뉘어 온 한 줄은 한 줄로 남기고, 줄바꿈 없이 끝난 마지막 줄도 남긴다", async () => {
    const dir = tempDir();
    process.env.E2E_LOG_DIR = dir;
    await run("process.stdout.write('abc'); setTimeout(() => { process.stdout.write('def\\nghi'); }, 200);");

    const lines = readFileSync(join(dir, "app-서버.log"), "utf8").trim().split("\n");
    expect(lines.map((line) => line.replace(/^\S+ /, ""))).toEqual(["abcdef", "ghi"]);
  }, 30_000);

  test("로그 파일에 쓰지 못해도 하네스와 서비스는 계속 간다", async () => {
    const dir = tempDir();
    process.env.E2E_LOG_DIR = dir;
    await run("console.log('a'); setTimeout(() => console.log('b'), 100);", () => rmSync(dir, { recursive: true, force: true })); // 쓰는 도중 폴더가 사라진 상황
    expect(existsSync(join(dir, "app-서버.log"))).toBe(false);
  }, 30_000);

  test("E2E_LOG_DIR이 없으면 어떤 로그 폴더도 만들지 않는다", async () => {
    const before = readdirSync(root).sort();
    await run("console.log('a');");
    expect(readdirSync(root).sort()).toEqual(before);
  }, 30_000);
});
