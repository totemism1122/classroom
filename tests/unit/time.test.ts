import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addDays,
  formatClock,
  fromDateColumn,
  fromTimeColumn,
  now,
  parseClock,
  secondsOfDay,
  seoulInstant,
  seoulParts,
  toDateColumn,
  today,
  toTimeColumn,
  weekday,
  weekdayOfDate,
  formatSeoulMinute,
  parseInstant,
  seoulMinuteToIso,
} from "@/lib/time";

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

describe("date·time 열 변환 (ADR 0024 8절)", () => {
  it("KST 0~9시는 UTC로는 전날이어도 서울 날짜·요일·초를 쓴다", () => {
    const at = new Date("2027-03-07T15:30:00Z"); // 서울 2027-03-08(월) 00:30
    expect(today(at)).toBe("2027-03-08");
    expect(weekday(at)).toBe(1);
    expect(secondsOfDay(at)).toBe(30 * 60);
    expect(toDateColumn(today(at)).toISOString()).toBe("2027-03-08T00:00:00.000Z");
  });

  it("날짜 열 왕복과 날짜 계산", () => {
    expect(fromDateColumn(toDateColumn("2027-02-28"))).toBe("2027-02-28");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
    expect(weekdayOfDate("2027-03-07")).toBe(0);
    expect(weekdayOfDate("2027-03-08")).toBe(1);
  });

  it("한국 날짜·초로 순간을 만든다", () => {
    expect(seoulInstant("2027-03-08", 0).toISOString()).toBe("2027-03-07T15:00:00.000Z");
    expect(seoulInstant("2027-03-08", 9 * 3600 + 30 * 60).toISOString()).toBe("2027-03-08T00:30:00.000Z");
    expect(secondsOfDay(seoulInstant("2027-03-08", 12345))).toBe(12345);
  });

  it("time 열 값 왕복(UTC getter)과 HH:MM 변환", () => {
    expect(fromTimeColumn(new Date("1970-01-01T09:05:30Z"))).toBe(9 * 3600 + 5 * 60 + 30);
    expect(toTimeColumn(9 * 3600 + 5 * 60).toISOString()).toBe("1970-01-01T09:05:00.000Z");
    expect(parseClock("09:05")).toBe(9 * 3600 + 5 * 60);
    expect(parseClock("23:59")).toBe(23 * 3600 + 59 * 60);
    for (const bad of ["24:00", "9:05", "09:60", "09:05:00", "", "ab:cd"]) expect(parseClock(bad), bad).toBeNull();
    expect(formatClock(9 * 3600 + 5 * 60 + 59)).toBe("09:05");
  });
});

describe("과제 마감의 시각(ISO 8601)", () => {
  it("오프셋이 있는 ISO 문자열만 순간으로 읽는다", () => {
    for (const ok of ["2027-04-12T10:00:00+09:00", "2027-04-12T01:00:00.000Z", "2027-04-12T10:00+09:00"]) expect(parseInstant(ok)?.toISOString()).toBe("2027-04-12T01:00:00.000Z");
    for (const bad of ["2027-02-29T10:00:00+09:00", "2027-04-12T24:00:00+09:00", "2027-04-12", "2027-04-12T10:00:00", "2027-04-12T10:00+25:00"]) expect(parseInstant(bad)).toBeNull();
  });
  it("입력 칸의 한국 날짜·시각과 오간다", () => {
    expect(seoulMinuteToIso("2027-01-01T00:00")).toBe("2027-01-01T00:00:00+09:00");
    expect(formatSeoulMinute(new Date("2026-12-31T15:00:00.000Z"))).toBe("2027-01-01T00:00");
  });
});
