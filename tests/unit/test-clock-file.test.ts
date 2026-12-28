import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { clockValue, createClockReader, parseClockSpec } from "@/lib/test-clock-file";
import { installServerClock, now } from "@/lib/time";

// ADR 0025 3절·8절: 시계 파일 해석, running 계산, 다시 읽기, now() 슬롯.

const dir = mkdtempSync(join(tmpdir(), "clock-file-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const spec = (at: string, running: boolean, setAtMs: number) => JSON.stringify({ at, running, setAtMs });

describe("시계 파일 해석", () => {
  it("빈 파일은 null(실제 시각), 깨진 JSON·잘못된 필드는 예외", () => {
    expect(parseClockSpec("")).toBeNull();
    expect(parseClockSpec("  \n")).toBeNull();
    expect(() => parseClockSpec("{깨짐")).toThrow(/JSON/);
    expect(() => parseClockSpec(JSON.stringify({ at: "x", running: true, setAtMs: 1 }))).toThrow(/at/);
    expect(() => parseClockSpec(JSON.stringify({ at: "2027-03-02T00:00:00Z", running: "yes", setAtMs: 1 }))).toThrow(/running/);
    expect(() => parseClockSpec(JSON.stringify({ at: "2027-03-02T00:00:00Z", running: true }))).toThrow(/setAtMs/);
  });

  it("running이면 쓴 뒤 흐른 시간을 더하고, 고정이면 at 그대로", () => {
    const at = "2027-03-02T01:00:00.000Z";
    expect(clockValue({ at, running: true, setAtMs: 1_000 }, 4_500).toISOString()).toBe("2027-03-02T01:00:03.500Z");
    expect(clockValue({ at, running: false, setAtMs: 1_000 }, 4_500).toISOString()).toBe(at);
  });
});

describe("시계 읽기", () => {
  it("없는 파일은 실제 시각, 빈 파일도 실제 시각", () => {
    expect(createClockReader(join(dir, "none.json"), () => 5_000)().getTime()).toBe(5_000);
    expect(createClockReader(write("empty.json", ""), () => 6_000)().getTime()).toBe(6_000);
  });

  it("깨진 파일은 호출마다 예외", () => {
    const read = createClockReader(write("broken.json", "{"), () => 1);
    expect(() => read()).toThrow();
    expect(() => read()).toThrow();
  });

  it("파일이 바뀌면(내용·크기·mtime) 다시 읽는다", () => {
    const path = write("live.json", spec("2027-03-02T00:00:00.000Z", false, 0));
    const read = createClockReader(path, () => 0);
    expect(read().toISOString()).toBe("2027-03-02T00:00:00.000Z");
    writeFileSync(path, spec("2027-04-07T00:00:00.000Z", false, 0));
    expect(read().toISOString()).toBe("2027-04-07T00:00:00.000Z");
  });
});

describe("now() 슬롯", () => {
  it("설치 전에는 실제 시각, 설치하면 그 값, 두 번 설치는 예외", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    expect(now().toISOString()).toBe("2030-01-01T00:00:00.000Z");
    installServerClock(() => new Date("2027-02-27T01:00:00Z"));
    expect(now().toISOString()).toBe("2027-02-27T01:00:00.000Z");
    expect(() => installServerClock(() => new Date())).toThrow(/이미/);
    vi.useRealTimers();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("classroom.serverClock")]; // 다른 시험으로 새지 않게
  });
});
