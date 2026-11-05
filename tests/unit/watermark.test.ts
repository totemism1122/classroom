import { describe, expect, it } from "vitest";
import { serverOffsetMs, watermarkText } from "@/components/protect/watermark";

// 워터마크 문구(ADR 0018 6절): `번호 이름 MM-DD HH:mm`, 이름이 없으면 번호만. 시각은 Asia/Seoul.
describe("watermarkText", () => {
  it("번호(두 자리)·이름·서울 시각이다: UTC 01:52는 서울 10:52", () => {
    expect(watermarkText({ number: 7, name: "홍길동" }, new Date("2026-10-21T01:52:30Z"))).toBe("07 홍길동 10-21 10:52");
  });

  it("이름이 없으면(null·빈 문자열) 번호와 시각만", () => {
    expect(watermarkText({ number: 23, name: null }, new Date("2026-10-21T01:52:00Z"))).toBe("23 10-21 10:52");
    expect(watermarkText({ number: 3, name: "" }, new Date("2026-10-21T01:52:00Z"))).toBe("03 10-21 10:52");
  });

  it("날짜는 서울 기준이다: UTC 15:30은 다음 날 00:30(자정은 24시가 아니라 00)", () => {
    expect(watermarkText({ number: 1, name: null }, new Date("2026-12-31T15:30:00Z"))).toBe("01 01-01 00:30");
  });

  it("세 자리 이상의 번호는 그대로 쓴다", () => {
    expect(watermarkText({ number: 105, name: "가" }, new Date("2026-03-02T00:05:00Z"))).toBe("105 가 03-02 09:05");
  });
});

describe("serverOffsetMs", () => {
  it("서버 시각 − 내 시계", () => {
    const client = Date.parse("2026-10-21T01:50:00Z");
    expect(serverOffsetMs("Wed, 21 Oct 2026 01:52:00 GMT", client)).toBe(120_000);
    expect(serverOffsetMs("Wed, 21 Oct 2026 01:49:00 GMT", client)).toBe(-60_000);
  });

  it("헤더가 없거나 읽을 수 없으면 null(보정하지 않는다)", () => {
    expect(serverOffsetMs(undefined, 0)).toBeNull();
    expect(serverOffsetMs("", 0)).toBeNull();
    expect(serverOffsetMs("어제쯤", 0)).toBeNull();
  });
});
