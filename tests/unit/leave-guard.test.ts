import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmLeave, setLeaveGuard } from "@/lib/leave-guard";

afterEach(() => {
  setLeaveGuard(null);
  vi.unstubAllGlobals();
});

describe("이탈 경고 (ADR 0016)", () => {
  it("경고할 것이 없으면 묻지 않고 떠나게 한다", () => {
    const confirm = vi.fn();
    vi.stubGlobal("window", { confirm });
    expect(confirmLeave()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("경고 문구가 있으면 그 문구로 묻고 사용자의 답을 따른다", () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    setLeaveGuard("코드 쪽지가 사라집니다");
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledWith("코드 쪽지가 사라집니다");
    confirm.mockReturnValue(true);
    expect(confirmLeave()).toBe(true);
  });

  it("null로 끄면 더 묻지 않는다", () => {
    const confirm = vi.fn();
    vi.stubGlobal("window", { confirm });
    setLeaveGuard("x");
    setLeaveGuard(null);
    expect(confirmLeave()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
