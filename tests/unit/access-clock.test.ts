import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nextCheckDelayMs, nextPhaseDelayMs, toSample, viewAt, WARN_BEFORE_MS } from "@/lib/access-clock";

// 학생 화면의 시간 외 안내·종료 경고가 쓰는 서버 기준 시계(이슈 145). 기기 시계(Date.now)는 쓰지 않고, 서버가 준 now와 응답을 받은 순간의 단조 시계 차이로만 지금을 어림한다.

const SERVER_NOW = Date.parse("2027-03-02T01:00:00.000Z");
const status = (over: Partial<{ open: boolean; closesAt: string | null; opensAt: string | null }>) => ({ open: true, closesAt: null, opensAt: null, ...over });

describe("toSample", () => {
  it("서버 now와 경계 시각을 밀리초로 바꾼다", () => {
    const sample = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T01:30:00.000Z" }), 5_000);
    expect(sample).toEqual({ serverNowMs: SERVER_NOW, receivedAtMs: 5_000, open: true, closesAtMs: SERVER_NOW + 30 * 60_000, opensAtMs: null });
  });

  it("now가 올바른 시각이 아니면 null", () => {
    expect(toSample("엉터리", status({}), 0)).toBeNull();
  });
});

describe("viewAt", () => {
  const sample = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T01:05:00.000Z" }), 10_000)!;

  it("종료까지 1분보다 많이 남으면 열림", () => {
    expect(viewAt(sample, 10_000)).toMatchObject({ phase: "open", remainingMs: 300_000 });
  });

  it("받은 뒤 흐른 시간(단조 시계)만큼 남은 시간이 줄어든다", () => {
    expect(viewAt(sample, 10_000 + 200_000)).toMatchObject({ phase: "open", remainingMs: 100_000 });
  });

  it("종료 1분 전부터 closing(경계 포함)", () => {
    expect(viewAt(sample, 10_000 + 300_000 - WARN_BEFORE_MS - 1).phase).toBe("open");
    expect(viewAt(sample, 10_000 + 300_000 - WARN_BEFORE_MS)).toMatchObject({ phase: "closing", remainingMs: WARN_BEFORE_MS });
  });

  it("종료 시각이 되면 닫힘, 다음 열림을 모르면 null", () => {
    expect(viewAt(sample, 10_000 + 300_000)).toMatchObject({ phase: "closed", remainingMs: 0, opensAtMs: null });
  });

  it("종료 시각이 없으면(8일 안에 닫히지 않음) 경고 없이 열림", () => {
    const open = toSample("2027-03-02T01:00:00.000Z", status({}), 0)!;
    expect(viewAt(open, 10 * 86_400_000)).toMatchObject({ phase: "open", remainingMs: null });
  });

  it("닫힌 응답은 다음 열림 시각까지 closed, 지나면 open(서버 확인 전 어림)", () => {
    const closed = toSample("2027-03-02T01:00:00.000Z", status({ open: false, opensAt: "2027-03-02T01:10:00.000Z" }), 0)!;
    expect(viewAt(closed, 599_999)).toMatchObject({ phase: "closed", opensAtMs: SERVER_NOW + 600_000 });
    expect(viewAt(closed, 600_000).phase).toBe("open");
  });
});

describe("nextPhaseDelayMs", () => {
  const sample = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T01:05:00.000Z" }), 0)!;

  it("열림에서는 종료 1분 전까지, closing에서는 종료까지, 그 뒤는 없음", () => {
    expect(nextPhaseDelayMs(sample, 0)).toBe(300_000 - WARN_BEFORE_MS);
    expect(nextPhaseDelayMs(sample, 250_000)).toBe(50_000);
    expect(nextPhaseDelayMs(sample, 300_000)).toBeNull();
  });

  it("닫힘에서는 다음 열림까지, 모르면 없음", () => {
    const closed = toSample("2027-03-02T01:00:00.000Z", status({ open: false, opensAt: "2027-03-02T01:10:00.000Z" }), 0)!;
    expect(nextPhaseDelayMs(closed, 100_000)).toBe(500_000);
    expect(nextPhaseDelayMs(toSample("2027-03-02T01:00:00.000Z", status({ open: false }), 0)!, 0)).toBeNull();
  });
});

describe("nextCheckDelayMs", () => {
  it("경계가 멀면 주기 점검 간격", () => {
    const s = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T05:00:00.000Z" }), 0)!;
    expect(nextCheckDelayMs(s, 0, 30_000)).toBe(30_000);
  });

  it("경계가 가까우면 경계 직후에 다시 묻는다", () => {
    const s = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T01:00:10.000Z" }), 0)!;
    expect(nextCheckDelayMs(s, 0, 30_000)).toBe(10_000 + 300);
  });

  it("경계가 이미 지났어도 폭주하지 않게 최소 간격을 둔다", () => {
    const s = toSample("2027-03-02T01:00:00.000Z", status({ closesAt: "2027-03-02T01:00:10.000Z" }), 0)!;
    expect(nextCheckDelayMs(s, 60_000, 30_000)).toBe(1_000);
  });
});

describe("기기 시계를 쓰지 않는다 (이슈 145)", () => {
  it("서버 기준 시계와 학생 시간 안내 컴포넌트는 Date.now()·인자 없는 new Date()를 쓰지 않는다", () => {
    const dir = join(process.cwd(), "src", "components", "access");
    const files = [join(process.cwd(), "src", "lib", "access-clock.ts"), ...readdirSync(dir).map((name) => join(dir, name)), join(process.cwd(), "src", "components", "sheets", "closed-tab-notice.tsx"), join(process.cwd(), "src", "components", "sheets", "student-sheet.tsx"), join(process.cwd(), "src", "components", "sheets", "time-gate.ts"), join(process.cwd(), "src", "lib", "access-poller.ts")];
    const offenders = files.filter((path) => /Date\.now\(\)|new Date\(\)/.test(readFileSync(path, "utf8").replace(/\/\/.*$/gm, "")));
    expect(offenders).toEqual([]);
  });
});

describe("타이머 지연 상한", () => {
  // setTimeout은 2^31-1ms(약 24.8일)를 넘는 지연을 즉시 실행해 끝없이 돈다.
  const HOUR = 3_600_000;
  const far = "2027-04-01T01:00:00.000Z"; // 30일 뒤

  it.each([
    ["마감·종료가 먼 열림", status({ closesAt: far })],
    ["다음 열림이 먼 닫힘", status({ open: false, opensAt: far })],
  ])("%s은 한 시간 뒤에 다시 계산한다", (_name, input) => {
    expect(nextPhaseDelayMs(toSample("2027-03-02T01:00:00.000Z", input, 0)!, 0)).toBe(HOUR);
  });
});
