import { describe, expect, it } from "vitest";
import { delayFor } from "@/components/access/use-tab-access";
import type { StudentAccess } from "@/modules/access/settings";

// 다음에 서버에 묻기까지의 시간(이슈 145·193). 수행평가 진행 상태는 "진행 아님"이 평상시라, 연습문제 화면이 닫힌 탭처럼 15초마다 묻지 않는다.

const NOW = "2027-03-02T01:00:00.000Z";
const closed = { open: false, closesAt: null, opensAt: null };
const access = (over: Partial<Pick<StudentAccess, "assessmentSession">> & { now?: string } = {}) =>
  ({ now: NOW, tabs: { assessment: closed }, assessmentSession: closed, windows: {}, ...over }) as unknown as StudentAccess;

describe("delayFor", () => {
  it("닫힌 탭은 다음 열림을 모르면 15초", () => {
    expect(delayFor(access(), ["assessment"], 0)).toBe(15_000);
  });

  it("수행평가 진행 상태는 진행이 아니어도 30초 간격(다음 시작을 몰라도, 서버 now를 못 읽어도)", () => {
    expect(delayFor(access(), ["assessmentSession"], 0)).toBe(30_000);
    expect(delayFor(access({ now: "엉터리" }), ["assessmentSession"], 0)).toBe(30_000);
  });

  it("다음 시작·끝이 가까우면 그 경계 직후로 당긴다", () => {
    expect(delayFor(access({ assessmentSession: { ...closed, opensAt: "2027-03-02T01:00:05.000Z" } }), ["assessmentSession"], 0)).toBe(5_300);
    expect(delayFor(access({ assessmentSession: { open: true, closesAt: "2027-03-02T01:00:05.000Z", opensAt: null } }), ["assessmentSession"], 0)).toBe(5_300);
  });
});

describe("delayFor: 과제 마감(ADR 0027)", () => {
  const open = { open: true, closesAt: null, opensAt: null };
  const withDeadline = (at: string) => ({ ...access(), tabs: { assessment: open }, deadlines: { t1: at } }) as unknown as StudentAccess;

  it("보는 과제의 마감이 가까우면 그 직후로 당긴다. 다른 과제·지난 마감은 보지 않는다", () => {
    expect(delayFor(withDeadline("2027-03-02T01:00:05.000Z"), ["assessment"], 0, "t1")).toBe(5_300);
    expect(delayFor(withDeadline("2027-03-02T01:00:05.000Z"), ["assessment"], 0, "t2")).toBe(30_000);
    expect(delayFor(withDeadline("2027-03-02T00:00:00.000Z"), ["assessment"], 0, "t1")).toBe(30_000);
  });
});
