import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestInfo } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clockFile, exclusiveClock, resetServerClock, setServerClock } from "../e2e/support/clock";

// 시험 시계는 시계 잠금을 쥔 시험만 옮긴다(이슈 282). Playwright는 beforeEach 하나가 실패해도 뒤의 beforeEach를 계속 돌리므로,
// 잠금 대기에 실패한 시험의 뒤 훅이 다른 시험이 쓰는 시계를 옮기면 그 시험의 학생 세션이 "만료"돼 401이 된다.

let dir: string;
const info = (id: string) => ({ project: { name: "unit" }, workerIndex: 0, testId: id, retry: 0, timeout: 1000, setTimeout: () => {} }) as unknown as TestInfo;
const holder = info("holder");
const waiter = info("waiter");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "classroom-clock-owner-"));
  mkdirSync(join(dir, "unit"));
  vi.stubEnv("E2E_CLOCK_DIR", dir);
  vi.stubEnv("E2E_DB_PORT", `owner-${process.pid}-${Date.now()}`); // 잠금 폴더 이름이 다른 실행과 겹치지 않게
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** exclusiveClock이 거는 훅을 그대로 받아 Playwright처럼 부른다. */
function hooks() {
  const before: ((fixtures: object, info: TestInfo) => Promise<void>)[] = [];
  const after: typeof before = [];
  exclusiveClock({ beforeEach: (hook: (typeof before)[number]) => before.push(hook), afterEach: (hook: (typeof before)[number]) => after.push(hook) } as never);
  return { enter: (i: TestInfo) => before[0]({}, i), leave: (i: TestInfo) => after[0]({}, i) };
}

describe("시험 시계의 주인", () => {
  it("잠금을 쥔 시험만 시계를 옮기고 끌 수 있다. 쥐지 못한 시험의 시도는 실패하고 시계는 그대로다", async () => {
    const clock = hooks();
    await clock.enter(holder);
    try {
      setServerClock(holder, { at: "2027-04-12T10:00:00+09:00" });
      const written = readFileSync(clockFile(holder), "utf8");

      // 잠금 대기에 실패한 시험의 뒤 beforeEach(admin-ai의 setServerClock(WEEKDAY))가 하는 일
      expect(() => setServerClock(waiter, { at: "2027-04-14T10:00:00+09:00" })).toThrow("잠금");
      expect(() => resetServerClock(waiter)).toThrow("잠금");
      expect(readFileSync(clockFile(holder), "utf8")).toBe(written);

      resetServerClock(holder);
      expect(existsSync(clockFile(holder))).toBe(false);
    } finally {
      await clock.leave(holder);
    }
    expect(() => setServerClock(holder, { at: "2027-04-12T10:00:00+09:00" })).toThrow("잠금"); // 풀고 난 뒤에도
  });
});
