import { describe, expect, it } from "vitest";
import { parseNotice } from "@/lib/notice-kinds";

describe("parseNotice", () => {
  it("허용 목록의 값만 안내 종류로 받는다", () => {
    expect(parseNotice("auto-login")).toBe("auto-login");
    expect(parseNotice("signed-in")).toBe("signed-in");
    expect(parseNotice("remember-off")).toBe("remember-off");
  });
  it("그 밖의 값·배열·없음은 무시한다", () => {
    expect(parseNotice("<script>")).toBeUndefined();
    expect(parseNotice(["auto-login", "remember-off"])).toBeUndefined();
    expect(parseNotice(undefined)).toBeUndefined();
  });
});
