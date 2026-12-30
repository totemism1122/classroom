import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchAccess, type AccessPoll } from "@/components/access/use-tab-access";

// 이슈 307: 한 강좌의 access 확인 요청은 화면의 여러 곳(메뉴의 자물쇠·안내·표)이 함께 쓴다.
const getJson = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ getJson }));
vi.mock("@/components/access/login-ended-notice", () => ({ announceLoginEnded: vi.fn() }));

const open = { open: true, closesAt: null, opensAt: null };
const data = { now: "2027-04-12T01:00:00.000Z", tabs: { materials: open, problems: open, portfolio: open, assessment: open }, aiBlock: open, windows: {} };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  getJson.mockReset().mockResolvedValue({ ok: true, data });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const watcher = (tabs: ("portfolio" | "assessment")[] = ["portfolio"]) => {
  const onPoll = vi.fn<(poll: AccessPoll) => void>();
  return { tabs, onPoll };
};

describe("watchAccess", () => {
  it("같은 강좌를 여럿이 봐도 요청은 하나이고 모두가 받는다", async () => {
    const a = watcher();
    const b = watcher(["assessment"]);
    const stopA = watchAccess("c1", a);
    const stopB = watchAccess("c1", b);
    await vi.advanceTimersByTimeAsync(0);
    expect(getJson).toHaveBeenCalledTimes(1);
    expect(a.onPoll).toHaveBeenCalledTimes(1);
    expect(b.onPoll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getJson).toHaveBeenCalledTimes(2);
    stopA();
    stopB();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getJson).toHaveBeenCalledTimes(2);
  });

  it("나중에 붙으면 바로 한 번 다시 묻고, 실패하면 모두에게 failed를 알린다", async () => {
    const a = watcher();
    const stopA = watchAccess("c2", a);
    await vi.advanceTimersByTimeAsync(0);
    const b = watcher();
    const stopB = watchAccess("c2", b);
    await vi.advanceTimersByTimeAsync(0);
    expect(getJson).toHaveBeenCalledTimes(2);
    getJson.mockResolvedValue({ ok: false, status: 500 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.onPoll.mock.lastCall![0]).toMatchObject({ data, failed: true });
    expect(b.onPoll.mock.lastCall![0]).toMatchObject({ failed: true });
    stopA();
    stopB();
  });

  it("로그인이 끝나 확인이 멈춰도 failed를 알린다", async () => {
    const a = watcher();
    const stop = watchAccess("c3", a);
    await vi.advanceTimersByTimeAsync(0);
    getJson.mockResolvedValue({ ok: false, status: 401 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.onPoll.mock.lastCall![0]).toMatchObject({ data, failed: true });
    stop();
  });
});
