import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, test } from "vitest";
import { Harness } from "../e2e/support/harness";
import { isAlive } from "../e2e/support/process-tree";
import { isPortFree } from "../e2e/support/ports";

const root = join(import.meta.dirname, "..", "..");
const driverPath = join(import.meta.dirname, "fixtures", "e2e-harness-driver.ts");

type Info = { driver: number; service: number; grandchild: number; port: number; runDir: string };
type Driver = { info: Promise<Info>; exit: Promise<{ code: number | null; output: string }>; pid: number; proceed: () => void };

function startDriver(scenario: string): Driver {
  const child = spawn(process.execPath, ["--import", "tsx", driverPath, scenario], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let resolveInfo!: (info: Info) => void;
  const info = new Promise<Info>((resolve) => (resolveInfo = resolve));
  const onLine = (line: string) => {
    output += `${line}\n`;
    if (line.startsWith("INFO ")) resolveInfo(JSON.parse(line.slice(5)) as Info);
  };
  createInterface({ input: child.stdout }).on("line", onLine);
  createInterface({ input: child.stderr }).on("line", onLine);
  const exit = new Promise<{ code: number | null; output: string }>((resolve) => child.on("close", (code) => resolve({ code, output })));
  return { info, exit, pid: child.pid!, proceed: () => child.stdin.end("go\n") };
}

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${timeoutMs}ms 안에 ${what}`);
}

async function expectCleaned(info: Info, timeoutMs = 20_000) {
  await waitUntil(() => !isAlive(info.service) && !isAlive(info.grandchild), timeoutMs, "서비스와 손자 프로세스가 사라지지 않았다");
  await waitUntil(() => isPortFree(info.port), timeoutMs, "포트가 풀리지 않았다");
  await waitUntil(() => !existsSync(info.runDir), timeoutMs, "임시 폴더가 지워지지 않았다");
}

// 이슈 #17: 중단된 E2E가 postgres·next·proxy를 남기고, 다음 실행이 그것을 재사용하거나 정지했다.
describe("E2E 하네스 수명주기", () => {
  test("정상 종료하면 서비스(손자 포함)·포트·임시 폴더가 모두 정리된다", async () => {
    const driver = startDriver("finish");
    const info = await driver.info;
    expect(isAlive(info.service)).toBe(true);
    expect(isAlive(info.grandchild)).toBe(true);
    const started = Date.now();
    driver.proceed(); // 생존을 확인했으니 정리를 시작하게 한다(#174)
    expect((await driver.exit).code).toBe(0);
    // POSIX: 정상 경로는 종료 대기를 이벤트 루프를 막지 않고 하므로 SHUTDOWN_GRACE(5초)를 다 기다리지 않는다. Windows에는 유예 시간이 없다.
    if (process.platform !== "win32") expect(Date.now() - started).toBeLessThan(5000);
    await expectCleaned(info);
  }, 60_000);

  test("하네스 프로세스가 강제 종료돼도(신호 처리 불가) 감시자가 서비스·임시 폴더를 정리한다", async () => {
    const driver = startDriver("hang");
    const info = await driver.info;
    expect(isAlive(info.service)).toBe(true);
    process.kill(driver.pid, "SIGKILL"); // Windows에서는 TerminateProcess: 정리 코드가 실행되지 않는다
    await driver.exit;
    await expectCleaned(info);
  }, 60_000);

  // Windows에서 child.kill(SIGTERM)은 즉시 강제 종료라 신호 핸들러를 시험할 수 없다. 위의 강제 종료 시험이 그 경로를 덮는다.
  test.skipIf(process.platform === "win32")("SIGTERM을 받으면 정리하고 143으로 끝난다", async () => {
    const driver = startDriver("hang");
    const info = await driver.info;
    process.kill(driver.pid, "SIGTERM");
    expect((await driver.exit).code).toBe(143);
    await expectCleaned(info);
  }, 60_000);

  test("서비스가 준비되기 전에 죽으면 기다리지 않고 이름·종료 코드·출력을 담아 실패한다", async () => {
    const started = Date.now();
    const { code, output } = await startDriver("crash").exit;
    expect(code).toBe(1);
    expect(output).toMatch(/DRIVER_ERROR.*crashing/);
    expect(output).toContain("3");
    expect(output).toContain("boom-output");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  test("준비 시간이 지나면 서비스 이름과 제한 시간을 담아 실패한다", async () => {
    const { code, output } = await startDriver("never-ready").exit;
    expect(code).toBe(1);
    expect(output).toMatch(/DRIVER_ERROR.*idle.*1500/);
  }, 60_000);

  // Windows에서 detached 프로세스는 콘솔이 없다. 그 아래에서 콘솔 프로그램을 windowsHide 없이 띄우면 새 콘솔 창이 생긴다
  // (embedded-postgres의 initdb·postgres, Playwright 워커가 그렇다). 사용자가 그 창을 닫으면 아래 프로세스가 죽는다.
  test.skipIf(process.platform !== "win32")("Windows: 서비스 아래에서 콘솔 프로그램을 띄워도 보이는 콘솔 창이 생기지 않는다", async () => {
    const countWindows = () =>
      Number(
        execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "fixtures", "console-windows.ps1")], {
          encoding: "utf8",
        }).trim(),
      );
    const harness = new Harness();
    try {
      const before = countWindows();
      const service = harness.spawn("console-child", process.execPath, [join(import.meta.dirname, "fixtures", "console-child.mjs")]);
      await harness.waitReady("console-child", service, async () => service.output().includes("READY"), { timeoutMs: 15_000 });
      await new Promise((resolve) => setTimeout(resolve, 2000)); // cmd.exe가 콘솔을 만들 시간
      expect(countWindows()).toBe(before);
    } finally {
      await harness.shutdown();
    }
  }, 60_000);
});
