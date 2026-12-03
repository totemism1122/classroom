import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessPoller, backoffMs, type PollOutcome } from "@/lib/access-poller";

// 서버 시간표를 묻는 반복 요청(이슈 145 리뷰): 실패하면 지수 백오프(2초~60초), 401이면 멈추고 세션 만료 처리로 넘긴다.

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("backoffMs", () => {
  it("2초에서 시작해 두 배씩, 60초가 상한", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffMs)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });
});

function make(outcomes: (() => PollOutcome<number>)[], nextDelay = () => 30_000) {
  let calls = 0;
  const onData = vi.fn();
  const onUnauthorized = vi.fn();
  const poller = new AccessPoller<number>({
    load: async () => outcomes[Math.min(calls++, outcomes.length - 1)](),
    onData,
    onUnauthorized,
    nextDelay,
  });
  return { poller, onData, onUnauthorized, calls: () => calls };
}

describe("AccessPoller", () => {
  it("첫 응답 전에 계속 실패해도 요청 수가 백오프로 제한된다(60초에 6번 이하)", async () => {
    const t = make([() => ({ kind: "error" })]);
    t.poller.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.calls()).toBeLessThanOrEqual(6);
    expect(t.calls()).toBeGreaterThan(1);
    t.poller.stop();
  });

  it("데이터가 있다가 실패해도 1초마다 묻지 않는다", async () => {
    const t = make([() => ({ kind: "ok", data: 1 }), () => ({ kind: "error" })], () => 1_000);
    t.poller.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.calls()).toBeLessThanOrEqual(7); // 성공 1 + 정상 간격 1번 + 백오프 2·4·8초…
    t.poller.stop();
  });

  it("성공하면 백오프가 풀리고 nextDelay 간격으로 묻는다", async () => {
    const t = make([() => ({ kind: "error" }), () => ({ kind: "ok", data: 7 })], () => 10_000);
    t.poller.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.onData).toHaveBeenCalledWith(7);
    const before = t.calls();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toBe(before + 1);
    t.poller.stop();
  });

  it("401이면 재시도를 멈추고 세션 만료 처리를 한 번 부른다", async () => {
    const t = make([() => ({ kind: "unauthorized" })]);
    t.poller.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(t.calls()).toBe(1);
    expect(t.onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("refresh()는 바로 묻고 stop() 뒤에는 묻지 않는다", async () => {
    const t = make([() => ({ kind: "ok", data: 1 })]);
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    t.poller.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls()).toBe(2);
    t.poller.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.calls()).toBe(2);
  });

  it("요청 중에 refresh()가 불려도 요청이 겹치지 않고, 응답 뒤 한 번 더 묻는다", async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const poller = new AccessPoller<number>({
      load: async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active--;
        return { kind: "ok", data: 1 };
      },
      onData: () => {},
      onUnauthorized: () => {},
      nextDelay: () => 30_000,
    });
    poller.start();
    await vi.advanceTimersByTimeAsync(50); // 첫 요청 진행 중
    poller.refresh();
    poller.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(maxActive).toBe(1);
    expect(calls).toBe(2);
    poller.stop();
  });
});
