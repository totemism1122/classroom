import { describe, expect, it } from "vitest";
import { deadlineSample } from "@/components/access/use-tab-access";
import { endingSoonMs, NOTICE_BEFORE_MS, toSample, WARN_BEFORE_MS } from "@/lib/access-clock";
import type { StudentAccess } from "@/modules/access/settings";

// 종료 5분 전의 조용한 안내(이슈 256). 시간표(·지금 열기)와 그 학생의 마감(연장 반영) 가운데 이른 쪽을 기준으로 한다. 1분 전부터는 기존 경고가 맡는다.

const NOW = "2027-04-12T01:00:00.000Z";
const after = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();
const tab = (seconds: number | null, open = true) => toSample(NOW, { open, closesAt: seconds === null ? null : after(seconds), opensAt: null }, 0);
/** access 응답의 deadlines에는 연장을 반영한 실제 마감이 온다(ADR 0027). */
const due = (seconds: number) => deadlineSample({ now: NOW, deadlines: { t: after(seconds) } } as unknown as StudentAccess, "t", 0);

describe("endingSoonMs", () => {
  it("5분 전(경계 포함)부터 1분 전 앞까지만 남은 시간을 준다", () => {
    expect([NOTICE_BEFORE_MS, WARN_BEFORE_MS]).toEqual([300_000, 60_000]);
    expect(endingSoonMs([tab(301)], 0)).toBeNull();
    expect(endingSoonMs([tab(300)], 0)).toBe(300_000);
    expect(endingSoonMs([tab(300)], 239_999)).toBe(60_001);
    expect(endingSoonMs([tab(300)], 240_000)).toBeNull();
  });

  it.each([
    ["마감이 시간표보다 이르면 마감", 600, 200, 200],
    ["마감이 시간표보다 늦으면 시간표", 200, 600, 200],
    ["연장한 마감도 시간표보다 이르면 연장한 시각", 600, 280, 280],
    ["연장한 마감이 시간표보다 늦으면 시간표", 250, 3_600, 250],
  ])("%s", (_name, closes, deadline, expected) => {
    expect(endingSoonMs([tab(closes), due(deadline)], 0)).toBe(expected * 1000);
  });

  it("지금 열기로 끝나는 시각이 바뀌면 새 시각을 따른다", () => {
    expect(endingSoonMs([tab(200), null], 0)).toBe(200_000);
    expect(endingSoonMs([tab(1_800), null], 0)).toBeNull();
    expect(endingSoonMs([tab(120), null], 0)).toBe(120_000);
  });

  it("5분보다 짧게 열렸으면 처음부터 남은 시간을 주고, 1분보다 짧으면 주지 않는다", () => {
    expect(endingSoonMs([tab(90)], 0)).toBe(90_000);
    expect(endingSoonMs([tab(50)], 0)).toBeNull();
  });

  it("표본을 받기 전의 낡은 초 표시로 계산해도 남은 시간이 늘어나지 않는다(이슈 266)", () => {
    const fresh = toSample(NOW, { open: true, closesAt: after(299), opensAt: null }, 5_000);
    expect(endingSoonMs([fresh], 4_000)).toBe(299_000);
  });

  it("끝 시각이 없거나, 어느 한쪽이 이미 닫혔으면 주지 않는다", () => {
    expect(endingSoonMs([tab(null), null], 0)).toBeNull();
    expect(endingSoonMs([], 0)).toBeNull();
    expect(endingSoonMs([tab(200), due(-1)], 0)).toBeNull();
    expect(endingSoonMs([tab(200, false), due(200)], 0)).toBeNull();
  });
});
