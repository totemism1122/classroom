import { describe, expect, it } from "vitest";
import { parseRange } from "@/modules/files/range";

// 파일 크기 1000바이트 기준 (인덱스 0~999)
const SIZE = 1000;
const range = (header: string | null) => parseRange(header, SIZE);

describe("Range 파서", () => {
  it("헤더가 없으면 전체다", () => {
    expect(range(null)).toEqual({ kind: "full" });
    expect(range("")).toEqual({ kind: "full" });
  });

  it("a-b: 양끝 포함, 끝이 파일을 넘으면 마지막 바이트로 자른다", () => {
    expect(range("bytes=0-99")).toEqual({ kind: "partial", start: 0, end: 99 });
    expect(range("bytes=900-5000")).toEqual({ kind: "partial", start: 900, end: 999 });
    expect(range("bytes=999-999")).toEqual({ kind: "partial", start: 999, end: 999 });
  });

  it("a-: 끝까지", () => {
    expect(range("bytes=500-")).toEqual({ kind: "partial", start: 500, end: 999 });
  });

  it("-n: 끝에서 n바이트, n이 파일보다 크면 전체 범위", () => {
    expect(range("bytes=-100")).toEqual({ kind: "partial", start: 900, end: 999 });
    expect(range("bytes=-5000")).toEqual({ kind: "partial", start: 0, end: 999 });
  });

  it("시작이 파일 끝 이후이거나 -0이면 416 대상이다", () => {
    expect(range("bytes=1000-")).toEqual({ kind: "unsatisfiable" });
    expect(range("bytes=1000-1100")).toEqual({ kind: "unsatisfiable" });
    expect(range("bytes=-0")).toEqual({ kind: "unsatisfiable" });
  });

  it("문법 오류·모르는 단위·여러 범위는 헤더가 없는 것으로 본다(전체 200)", () => {
    for (const header of ["bytes=", "bytes=-", "bytes=abc", "bytes=5-2", "bytes=0-1,5-9", "items=0-5", "bytes 0-5", "bytes=0-1e3", "bytes=-1-2", "bytes=99999999999999999999-"]) {
      expect(range(header), header).toEqual({ kind: "full" });
    }
  });

  it("크기 0인 파일에는 어떤 범위도 줄 수 없다 (-n 포함, 오류 없이 416 대상)", () => {
    for (const header of ["bytes=-5", "bytes=0-", "bytes=0-9", "bytes=-0"]) expect(parseRange(header, 0), header).toEqual({ kind: "unsatisfiable" });
    expect(parseRange(null, 0)).toEqual({ kind: "full" });
  });

  it("앞뒤 공백은 무시한다", () => {
    expect(range(" bytes=0-9 ")).toEqual({ kind: "partial", start: 0, end: 9 });
  });
});
