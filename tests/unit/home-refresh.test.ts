import { describe, expect, it } from "vitest";
import { nextHomeRefresh, withClosedTabs } from "@/lib/home-refresh";

// 학생 홈의 새로 읽기(이슈 339, ADR 0040 5절): 탭의 열림·닫힘이 서버가 그린 것과 달라졌을 때 한 번만 읽는다.

describe("nextHomeRefresh", () => {
  it("서버가 그린 것과 같으면 읽지 않는다(첫 /access 응답만으로는 바뀌지 않는다)", () => {
    expect(nextHomeRefresh("1111", "1111", null)).toEqual({ refresh: false, requested: null });
  });

  it("달라지면 읽고, 같은 상태가 다시 와도 되풀이하지 않는다", () => {
    const first = nextHomeRefresh("1111", "1110", null);
    expect(first).toEqual({ refresh: true, requested: "1110" });
    // 새로 읽기가 늦거나 실패해 서버 화면이 그대로인 동안
    expect(nextHomeRefresh("1111", "1110", first.requested)).toEqual({ refresh: false, requested: "1110" });
  });

  it("서버 화면이 따라오면 기억을 지워, 나중에 같은 변화가 또 생기면 다시 읽는다", () => {
    const caught = nextHomeRefresh("1110", "1110", "1110");
    expect(caught).toEqual({ refresh: false, requested: null });
    expect(nextHomeRefresh("1111", "1110", caught.requested)).toEqual({ refresh: true, requested: "1110" });
  });

  it("읽기를 청한 뒤 또 다른 상태가 되면 다시 읽는다", () => {
    expect(nextHomeRefresh("1111", "1100", "1110")).toEqual({ refresh: true, requested: "1100" });
  });
});

describe("withClosedTabs", () => {
  it("수행평가의 열림은 목록을 거른 판정을 따른다(두 판정 사이에 시각이 넘어간 경우)", () => {
    const tabs = { assessment: { open: true }, portfolio: { open: false } } as Parameters<typeof withClosedTabs<{ open: boolean }>>[0];
    expect(withClosedTabs(tabs, ["assessment"]).assessment.open).toBe(false);
    expect(withClosedTabs(tabs, []).portfolio.open).toBe(false);
    expect(withClosedTabs({ ...tabs, assessment: { open: false } }, []).assessment.open).toBe(true);
  });
});
