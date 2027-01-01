import { describe, expect, it } from "vitest";
import { minutesLeft, toSample, type TabSample } from "@/lib/access-clock";

// 탭에 보이는 남은 분(이슈 337). 60분 안에 닫히는 열린 탭만, 올림해서.
const NOW = "2027-04-12T10:00:00+09:00";
const closingIn = (ms: number): TabSample => toSample(NOW, { open: true, closesAt: new Date(Date.parse(NOW) + ms).toISOString(), opensAt: null }, 0)!;

describe("minutesLeft", () => {
  it("60분 남으면 60, 그보다 많으면 없다", () => {
    expect(minutesLeft(closingIn(60 * 60_000), 0)).toBe(60);
    expect(minutesLeft(closingIn(60 * 60_000 + 1), 0)).toBeNull();
    expect(minutesLeft(closingIn(60 * 60_000 + 1), 1)).toBe(60); // 시간이 흘러 60분 안이 된다
  });

  it("올림한다: 1분 안은 1, 1분을 넘으면 2", () => {
    expect(minutesLeft(closingIn(60_000), 0)).toBe(1);
    expect(minutesLeft(closingIn(1), 0)).toBe(1);
    expect(minutesLeft(closingIn(60_001), 0)).toBe(2);
    expect(minutesLeft(closingIn(32 * 60_000), 10_000)).toBe(32);
  });

  it("닫혔으면 없다", () => {
    expect(minutesLeft(closingIn(60_000), 60_000)).toBeNull();
    expect(minutesLeft(toSample(NOW, { open: false, closesAt: null, opensAt: "2027-04-12T10:30:00+09:00" }, 0)!, 0)).toBeNull();
  });

  it("경계가 없거나 아직 모르면 없다", () => {
    expect(minutesLeft(toSample(NOW, { open: true, closesAt: null, opensAt: null }, 0)!, 0)).toBeNull();
    expect(minutesLeft(null, 0)).toBeNull();
  });

  it("받기 전 시각으로는 남은 시간이 늘지 않는다", () => {
    const sample = { ...closingIn(5 * 60_000), receivedAtMs: 100_000 };
    expect(minutesLeft(sample, 10_000)).toBe(5);
  });
});
