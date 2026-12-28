import { describe, expect, it } from "vitest";
import { isOpenAt, isScheduledOpenAt, nextChange, type AccessData, type OverrideMode, type WindowRule } from "@/modules/access/rules";

// ADR 0024 2절의 판정 표. 2027-03-08은 월요일, 03-09 화, 03-13 토, 03-14 일. 시각은 모두 KST 벽시계다.

const kst = (text: string) => new Date(`${text}+09:00`);
const hm = (h: number, m = 0) => h * 3600 + m * 60;
const win = (weekday: number, start: number, end: number): WindowRule => ({ weekday, startSec: start, endSec: end });
const data = (parts: { manualUntil?: Date | null; overrides?: Record<string, OverrideMode>; windows?: WindowRule[] } = {}): AccessData => ({
  manualUntil: parts.manualUntil ?? null,
  overrides: new Map(Object.entries(parts.overrides ?? {})),
  windows: parts.windows ?? [],
});

const MON_9_TO_10 = [win(1, hm(9), hm(10))];

describe("isOpenAt: 시간표", () => {
  it("시간표가 하나도 없으면 언제나 열림", () => {
    for (const at of ["2027-03-08T03:00:00", "2027-03-13T12:00:00", "2027-03-14T23:59:59"]) expect(isOpenAt(data(), kst(at)), at).toBe(true);
  });

  it("시작 정각은 열림, 종료 정각은 닫힘(반열림 구간)", () => {
    const d = data({ windows: MON_9_TO_10 });
    expect(isOpenAt(d, kst("2027-03-08T08:59:59"))).toBe(false);
    expect(isOpenAt(d, kst("2027-03-08T09:00:00"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T09:59:59"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T09:59:59.999"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T10:00:00"))).toBe(false);
  });

  it("요일이 다르면 같은 시각이라도 닫힘(월 구간은 화요일에 닫힘)", () => {
    const d = data({ windows: MON_9_TO_10 });
    expect(isOpenAt(d, kst("2027-03-09T09:30:00"))).toBe(false);
    expect(isOpenAt(d, kst("2027-03-08T09:30:00"))).toBe(true);
  });

  it("같은 요일의 구간 여러 개와 겹치는 구간은 합집합", () => {
    const d = data({ windows: [win(1, hm(9), hm(10)), win(1, hm(11), hm(12)), win(1, hm(11, 30), hm(13))] });
    expect(isOpenAt(d, kst("2027-03-08T10:30:00"))).toBe(false);
    expect(isOpenAt(d, kst("2027-03-08T11:00:00"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T12:30:00"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T13:00:00"))).toBe(false);
  });

  it("KST 0~9시는 UTC로는 전날이지만 한국 날짜·요일로 판정한다", () => {
    // 월요일 00:00~09:00 구간. 이 시각은 UTC로 일요일 15:00~24:00이다.
    const d = data({ windows: [win(1, 0, hm(9))] });
    expect(isOpenAt(d, new Date("2027-03-07T15:00:00Z"))).toBe(true); // 월 00:00 KST
    expect(isOpenAt(d, new Date("2027-03-07T23:59:59Z"))).toBe(true); // 월 08:59:59 KST
    expect(isOpenAt(d, new Date("2027-03-08T00:00:00Z"))).toBe(false); // 월 09:00 KST
    expect(isOpenAt(d, new Date("2027-03-07T14:59:59Z"))).toBe(false); // 일 23:59:59 KST
  });

  it("마지막 구간 끝 23:59 정각 이후는 닫힘, 자정은 다음 날 요일로 넘어간다", () => {
    const d = data({ windows: [win(1, hm(23), hm(23, 59))] });
    expect(isOpenAt(d, kst("2027-03-08T23:58:59"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T23:59:00"))).toBe(false);
    expect(isOpenAt(d, kst("2027-03-09T00:00:00"))).toBe(false);
  });
});

describe("isOpenAt: 우선순위", () => {
  const monday = kst("2027-03-08T09:30:00");
  const outside = kst("2027-03-08T14:00:00");

  it("override closed는 시간표 안에서도 닫는다", () => {
    expect(isOpenAt(data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "closed" } }), monday)).toBe(false);
  });

  it("override open은 시간표 밖에서도 연다", () => {
    expect(isOpenAt(data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "open" } }), outside)).toBe(true);
  });

  it("시간표가 없는 탭에도 override closed가 걸린다", () => {
    expect(isOpenAt(data({ overrides: { "2027-03-08": "closed" } }), outside)).toBe(false);
  });

  it("override는 그 날짜 하루 전체에만 걸린다(전날·다음 날은 시간표대로)", () => {
    const d = data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "closed" } });
    expect(isOpenAt(d, kst("2027-03-07T23:59:59"))).toBe(false); // 일요일, 시간표 밖
    expect(isOpenAt(d, kst("2027-03-15T09:30:00"))).toBe(true); // 다음 월요일, 시간표 안
    expect(isOpenAt(d, kst("2027-03-08T00:00:00"))).toBe(false); // 자정부터 override
    expect(isOpenAt(d, kst("2027-03-08T23:59:59"))).toBe(false);
  });

  it("override 날짜는 한국 날짜 기준이다(UTC 전날 15시는 이미 한국 날짜)", () => {
    const d = data({ overrides: { "2027-03-08": "closed" } });
    expect(isOpenAt(d, new Date("2027-03-07T15:00:00Z"))).toBe(false);
    expect(isOpenAt(d, new Date("2027-03-07T14:59:59Z"))).toBe(true);
  });

  it("manual_open이 유효하면 override closed와 시간표 밖을 모두 이긴다", () => {
    const d = data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "closed" }, manualUntil: kst("2027-03-08T14:30:00") });
    expect(isOpenAt(d, outside)).toBe(true);
  });

  it("manual_open 만료 정각에 닫히고(until_at > now만 유효) 이후는 시간표·override로 돌아간다", () => {
    const d = data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "closed" }, manualUntil: kst("2027-03-08T14:30:00") });
    expect(isOpenAt(d, kst("2027-03-08T14:29:59.999"))).toBe(true);
    expect(isOpenAt(d, kst("2027-03-08T14:30:00"))).toBe(false);
    expect(isOpenAt(d, kst("2027-03-08T15:00:00"))).toBe(false);
    // 만료된 manual_open이 있어도 시간표 안이면 시간표대로 열린다
    expect(isOpenAt(data({ windows: MON_9_TO_10, manualUntil: kst("2027-03-08T09:00:00") }), monday)).toBe(true);
  });
});

describe("nextChange: 다음 경계 시각", () => {
  it("열려 있으면 구간 끝, 닫혀 있으면 다음 구간 시작", () => {
    const d = data({ windows: [win(1, hm(9), hm(10)), win(3, hm(9), hm(10))] });
    expect(nextChange(d, kst("2027-03-08T09:30:00"))).toEqual(kst("2027-03-08T10:00:00"));
    expect(nextChange(d, kst("2027-03-08T10:00:00"))).toEqual(kst("2027-03-10T09:00:00")); // 수요일
    expect(nextChange(d, kst("2027-03-08T08:00:00"))).toEqual(kst("2027-03-08T09:00:00"));
  });

  it("끝과 시작이 맞붙은 구간은 경계가 아니다", () => {
    const d = data({ windows: [win(1, hm(9), hm(10)), win(1, hm(10), hm(11))] });
    expect(nextChange(d, kst("2027-03-08T09:30:00"))).toEqual(kst("2027-03-08T11:00:00"));
  });

  it("시간표가 없으면 열림이 계속되어 null, override closed가 있으면 그날 자정", () => {
    expect(nextChange(data(), kst("2027-03-08T09:30:00"))).toBeNull();
    expect(nextChange(data({ overrides: { "2027-03-10": "closed" } }), kst("2027-03-08T09:30:00"))).toEqual(kst("2027-03-10T00:00:00"));
  });

  it("override closed인 날은 건너뛰고, 열린 override는 자정에 시작한다", () => {
    const closedMonday = data({ windows: MON_9_TO_10, overrides: { "2027-03-08": "closed" } });
    expect(nextChange(closedMonday, kst("2027-03-08T08:00:00"))).toEqual(kst("2027-03-15T09:00:00"));
    const openSunday = data({ windows: MON_9_TO_10, overrides: { "2027-03-14": "open" } });
    expect(nextChange(openSunday, kst("2027-03-13T12:00:00"))).toEqual(kst("2027-03-14T00:00:00"));
    expect(nextChange(openSunday, kst("2027-03-14T12:00:00"))).toEqual(kst("2027-03-15T00:00:00"));
  });

  it("수동 열기 중이면 만료 시각(시간표 안으로 이어지면 시간표 끝)", () => {
    const d = data({ windows: MON_9_TO_10, manualUntil: kst("2027-03-08T14:30:00") });
    expect(nextChange(d, kst("2027-03-08T14:00:00"))).toEqual(kst("2027-03-08T14:30:00"));
    const overlapping = data({ windows: MON_9_TO_10, manualUntil: kst("2027-03-08T09:30:00") });
    expect(nextChange(overlapping, kst("2027-03-08T09:10:00"))).toEqual(kst("2027-03-08T10:00:00"));
  });

  it("범위 안에 바뀜이 없으면 null(월요일 하루 종일 구간이 매주 이어지는 것은 아님)", () => {
    const d = data({ windows: [win(1, 0, hm(23, 59))] });
    expect(nextChange(d, kst("2027-03-08T09:00:00"))).toEqual(kst("2027-03-08T23:59:00"));
    expect(nextChange(data({ windows: [win(1, hm(9), hm(10))] }), kst("2027-03-08T08:00:00"), 0)).toEqual(kst("2027-03-08T09:00:00"));
    expect(nextChange(data({ windows: [win(1, hm(9), hm(10))] }), kst("2027-03-08T10:30:00"), 3)).toBeNull();
  });

  it("연말·윤일을 넘는 경계: 12-31 → 다음 해 1-1, 2028-02-28 → 02-29(윤일) → 03-01", () => {
    // 2027-12-31은 금요일, 2028-01-01 토, 2028-01-03 월. 2028-02-28 월, 02-29 화, 03-01 수.
    const monday = data({ windows: [win(1, hm(9), hm(10))] });
    expect(nextChange(monday, kst("2027-12-31T12:00:00"))).toEqual(kst("2028-01-03T09:00:00"));
    const closedLeap = data({ windows: [win(2, hm(9), hm(10))], overrides: { "2028-02-29": "closed" } });
    expect(nextChange(closedLeap, kst("2028-02-28T12:00:00"))).toEqual(kst("2028-03-07T09:00:00")); // 윤일 화요일은 닫힘, 다음 화요일
    const openLeap = data({ windows: [win(1, hm(9), hm(10))], overrides: { "2028-02-29": "open" } });
    expect(nextChange(openLeap, kst("2028-02-28T10:00:00"))).toEqual(kst("2028-02-29T00:00:00"));
    expect(nextChange(openLeap, kst("2028-02-29T12:00:00"))).toEqual(kst("2028-03-01T00:00:00"));
    const newYear = data({ windows: [win(6, hm(9), hm(10))] }); // 2028-01-01은 토요일
    expect(nextChange(newYear, kst("2027-12-31T23:59:59"))).toEqual(kst("2028-01-01T09:00:00"));
  });
});

describe("isScheduledOpenAt: 설정으로 연 것만(수행평가 중 AI 차단, ADR 0024 2절)", () => {
  it("설정이 없으면 항상 열림이어도 false, 설정으로 열렸으면 true", () => {
    const at = kst("2027-03-08T09:30:00");
    expect(isScheduledOpenAt(data(), at)).toBe(false);
    expect(isScheduledOpenAt(data({ manualUntil: kst("2027-03-08T09:00:00") }), at)).toBe(false); // 지난 수동 열기는 설정이 아니다
    expect(isScheduledOpenAt(data({ windows: MON_9_TO_10 }), at)).toBe(true);
    expect(isScheduledOpenAt(data({ overrides: { "2027-03-08": "open" } }), at)).toBe(true);
    expect(isScheduledOpenAt(data({ overrides: { "2027-03-08": "closed" }, windows: MON_9_TO_10 }), at)).toBe(false);
  });

  it("nextChange에 넘기면 날짜 예외의 시작·끝(자정)을 경계로 잡는다", () => {
    const d = data({ overrides: { "2027-03-10": "open" } });
    expect(nextChange(d, kst("2027-03-08T09:30:00"), 8, isScheduledOpenAt)).toEqual(kst("2027-03-10T00:00:00"));
    expect(nextChange(d, kst("2027-03-10T09:30:00"), 8, isScheduledOpenAt)).toEqual(kst("2027-03-11T00:00:00"));
  });
});
