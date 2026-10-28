import { afterEach, describe, expect, it, vi } from "vitest";
import { now, seoulParts, today, weekday } from "@/lib/time";

describe("Asia/Seoul 시간 헬퍼", () => {
  afterEach(() => vi.useRealTimers());

  it("UTC 15:30은 서울에서는 다음 날 00:30이다", () => {
    const at = new Date("2027-03-02T15:30:00Z");
    expect(today(at)).toBe("2027-03-03");
    expect(seoulParts(at)).toEqual({ date: "2027-03-03", weekday: 3, hour: 0, minute: 30, second: 0 });
  });

  it("자정은 24시가 아니라 0시로 나온다", () => {
    expect(seoulParts(new Date("2027-03-02T15:00:00Z")).hour).toBe(0);
  });

  it("요일은 일요일=0 … 토요일=6", () => {
    expect(weekday(new Date("2027-03-01T03:00:00Z"))).toBe(1); // 2027-03-01 월요일
    expect(weekday(new Date("2027-03-06T03:00:00Z"))).toBe(6); // 토요일
    expect(weekday(new Date("2027-03-07T03:00:00Z"))).toBe(0); // 일요일
    // UTC로는 토요일 22:00이지만 서울은 일요일 07:00
    expect(weekday(new Date("2027-03-06T22:00:00Z"))).toBe(0);
  });

  it("서버 TZ 환경변수가 달라도 결과가 같다", () => {
    const at = new Date("2027-12-31T14:59:59Z");
    const original = process.env.TZ;
    try {
      const results = ["UTC", "America/Los_Angeles", "Asia/Tokyo"].map((tz) => {
        process.env.TZ = tz;
        return seoulParts(at);
      });
      for (const r of results) expect(r).toEqual({ date: "2027-12-31", weekday: 5, hour: 23, minute: 59, second: 59 });
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("now()는 주입한 시계를 따른다", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-02T15:30:00Z"));
    expect(now().toISOString()).toBe("2027-03-02T15:30:00.000Z");
    expect(today()).toBe("2027-03-03");
    expect(weekday()).toBe(3);
  });
});
