import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ADR 0025 4절: 가드가 하나라도 실패하면 exit(1)이고 시계는 설치되지 않는다. exit가 끝나지 않아도(주입·모의) 다음 가드로 넘어가 설치되면 안 된다.

const guards = vi.hoisted(() => ({
  checkRuntime: vi.fn(),
  checkDatabaseUrl: vi.fn(),
  checkBindHost: vi.fn(),
  checkClockFile: vi.fn(),
  checkTestDatabase: vi.fn(),
}));
vi.mock("@/lib/test-clock-guard", () => guards);
vi.mock("@/lib/db", () => ({ db: { $queryRawUnsafe: vi.fn() } }));
vi.mock("@/lib/test-clock-file", () => ({ createClockReader: () => () => new Date("2027-04-14T01:00:00Z") }));

import { installTestClock } from "@/lib/test-clock-install";

const SLOT = Symbol.for("classroom.serverClock");
const slot = () => (globalThis as Record<symbol, unknown>)[SLOT];
const env = { E2E_CLOCK_FILE: "/tmp/classroom-e2e-x/clock/ipad-clock/clock.json", E2E_CLOCK_DB_TOKEN: "t", DATABASE_URL: "x", HOSTNAME: "127.0.0.1" };
const NAMES = ["checkRuntime", "checkDatabaseUrl", "checkBindHost", "checkClockFile", "checkTestDatabase"] as const;

beforeEach(() => {
  for (const name of NAMES) guards[name].mockReset().mockResolvedValue({ ok: true });
  delete (globalThis as Record<symbol, unknown>)[SLOT];
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[SLOT];
  vi.restoreAllMocks();
});

describe("installTestClock", () => {
  it("가드가 모두 통과할 때만 설치하고 배너를 낸다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exit = vi.fn() as unknown as (code: number) => never;
    await installTestClock(env, exit);
    expect(exit).not.toHaveBeenCalled();
    expect(slot()).toBeTypeOf("function");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[TEST CLOCK ENABLED]"));
  });

  it.each(NAMES)("%s가 실패하면 exit(1)이 불리고 설치되지 않는다", async (name) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    guards[name].mockResolvedValue({ ok: false, reason: "거부" });
    const exit = vi.fn(() => {
      throw new Error("exit");
    }) as unknown as (code: number) => never;
    await expect(installTestClock(env, exit)).rejects.toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(slot()).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(NAMES)("%s 실패 뒤 exit가 끝나지 않아도 설치되지 않는다", async (name) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    guards[name].mockResolvedValue({ ok: false, reason: "거부" });
    const exit = vi.fn() as unknown as (code: number) => never; // 돌아오는 exit
    await expect(installTestClock(env, exit)).rejects.toThrow();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(slot()).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("시계 파일 경로가 없으면 거부한다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn() as unknown as (code: number) => never;
    await expect(installTestClock({ ...env, E2E_CLOCK_FILE: undefined }, exit)).rejects.toThrow();
    expect(exit).toHaveBeenCalledWith(1);
    expect(slot()).toBeUndefined();
  });
});
