import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_KEY, readSidebarPref, writeSidebarPref } from "@/lib/sidebar-state";

// 저장소가 막힌 환경(사생활 보호 모드, 차단된 사이트 데이터)에서도 던지지 않고 이 탭 안에서는 동작해야 한다.
const memoryStorage = () => {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k), map };
};

afterEach(() => {
  vi.unstubAllGlobals();
  writeSidebarPref(null);
});

describe("사이드바 접힘 상태", () => {
  it("저장된 값을 읽고 쓴다", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    expect(readSidebarPref()).toBeNull();
    writeSidebarPref("collapsed");
    expect(storage.map.get(SIDEBAR_KEY)).toBe("collapsed");
    expect(readSidebarPref()).toBe("collapsed");
    writeSidebarPref("expanded");
    expect(readSidebarPref()).toBe("expanded");
  });

  it("알 수 없는 저장값은 무시한다", () => {
    const storage = memoryStorage();
    storage.map.set(SIDEBAR_KEY, "weird");
    vi.stubGlobal("localStorage", storage);
    expect(readSidebarPref()).toBeNull();
  });

  it("저장소 접근이 던져도 읽기·쓰기가 던지지 않고 이 탭에서는 값이 유지된다", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(() => writeSidebarPref("collapsed")).not.toThrow();
    expect(readSidebarPref()).toBe("collapsed");
  });

  it("localStorage 자체가 없어도(서버) 던지지 않는다", () => {
    expect(readSidebarPref()).toBeNull();
    expect(() => writeSidebarPref("expanded")).not.toThrow();
  });

  it("값이 바뀌면 구독자에게 알린다", async () => {
    const { subscribeSidebarPref } = await import("@/lib/sidebar-state");
    const listener = vi.fn();
    const unsubscribe = subscribeSidebarPref(listener);
    writeSidebarPref("collapsed");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeSidebarPref("expanded");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("사이드바 임시 접기(그리드 진입)", () => {
  it("임시 값은 저장하지 않고 저장된 선택을 바꾸지 않으며, 해제하면 저장된 선택으로 돌아간다", async () => {
    const { setSidebarOverride } = await import("@/lib/sidebar-state");
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    writeSidebarPref("expanded");
    setSidebarOverride("collapsed");
    expect(readSidebarPref()).toBe("collapsed");
    expect(storage.map.get(SIDEBAR_KEY)).toBe("expanded");
    setSidebarOverride(null);
    expect(readSidebarPref()).toBe("expanded");
  });

  it("사용자가 직접 접기·펼치기를 하면 임시 값이 사라지고 그 선택이 이긴다", async () => {
    const { setSidebarOverride } = await import("@/lib/sidebar-state");
    vi.stubGlobal("localStorage", memoryStorage());
    setSidebarOverride("collapsed");
    writeSidebarPref("expanded");
    expect(readSidebarPref()).toBe("expanded");
    setSidebarOverride(null);
    expect(readSidebarPref()).toBe("expanded");
  });
});
