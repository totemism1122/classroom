import { describe, expect, it } from "vitest";
import { registerBeforeLogout, runBeforeLogout } from "@/lib/logout-hooks";

describe("로그아웃 직전 훅", () => {
  it("경고가 없으면 null이고, 있으면 모아서 돌려준다", async () => {
    expect(await runBeforeLogout()).toBeNull();
    const a = registerBeforeLogout(async () => "하나");
    const b = registerBeforeLogout(async () => null);
    const c = registerBeforeLogout(async () => "둘");
    expect(await runBeforeLogout()).toBe("하나\n둘");
    a();
    b();
    c();
    expect(await runBeforeLogout()).toBeNull();
  });

  it("훅이 던져도 로그아웃을 막지 않는다", async () => {
    const off = registerBeforeLogout(async () => Promise.reject(new Error("x")));
    expect(await runBeforeLogout()).toBeNull();
    off();
  });
});
