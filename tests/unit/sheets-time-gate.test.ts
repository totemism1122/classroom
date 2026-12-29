import { describe, expect, it, vi } from "vitest";
import { combinePhase, createTimeGate } from "@/components/sheets/time-gate";

// 종료·재개 처리(이슈 145 리뷰): 닫히면 저장을 기다리지 않고 바로 잠그고, 다시 열리면 언제나 보관분을 보낸다.

const saver = () => ({ flush: vi.fn(() => new Promise<void>(() => {})), retry: vi.fn(async () => {}) }); // flush는 끝나지 않는다(와이파이 끊김)

describe("createTimeGate", () => {
  it("닫히면 flush가 끝나기를 기다리지 않고 즉시 잠근다", () => {
    const s = saver();
    const onLock = vi.fn();
    const gate = createTimeGate(s, onLock);
    gate.apply("closed");
    expect(gate.locked()).toBe(true);
    expect(onLock).toHaveBeenCalledWith(true);
    expect(s.flush).toHaveBeenCalledTimes(1);
  });

  it("flush가 끝나기 전에 다시 열려도 풀리고 보관분을 retry한다", () => {
    const s = saver();
    const gate = createTimeGate(s, () => {});
    gate.apply("closed");
    gate.apply("open");
    expect(gate.locked()).toBe(false);
    expect(s.retry).toHaveBeenCalledTimes(1);
  });

  it("closing에서는 한 번 저장만 하고 잠그지 않으며, 열려 있던 중에는 retry하지 않는다", () => {
    const s = saver();
    const gate = createTimeGate(s, () => {});
    gate.apply("open");
    gate.apply("closing");
    expect(gate.locked()).toBe(false);
    expect(s.flush).toHaveBeenCalledTimes(1);
    expect(s.retry).not.toHaveBeenCalled();
  });

  it("unknown(서버 응답 전)은 아무것도 하지 않는다", () => {
    const s = saver();
    createTimeGate(s, () => {}).apply("unknown");
    expect(s.flush).not.toHaveBeenCalled();
  });

  it("closed가 반복되어도 잠금·flush는 한 번", () => {
    const s = saver();
    const gate = createTimeGate(s, () => {});
    gate.apply("closed");
    gate.apply("closed");
    expect(s.flush).toHaveBeenCalledTimes(1);
  });
});

describe("combinePhase: 탭 시간과 과제 마감", () => {
  it.each([
    ["open", null, "open"],
    ["unknown", null, "unknown"],
    ["open", "closed", "closed"],
    ["closed", "open", "closed"],
    ["open", "closing", "closing"],
    ["closing", "open", "closing"],
    ["unknown", "closed", "closed"],
    ["open", "open", "open"],
  ] as const)("탭 %s + 마감 %s = %s", (tab, deadline, expected) => {
    expect(combinePhase(tab, deadline)).toBe(expected);
  });
});
