import { describe, expect, it } from "vitest";
import { materialTab } from "@/lib/material-kinds";

describe("materialTab: 주소의 ?tab= 값 (ADR 0026)", () => {
  it("아는 값은 그대로, 없거나 모르는 값·여러 번 온 값(배열)은 기본 탭(video)이다", () => {
    expect(materialTab("document")).toBe("document");
    expect(materialTab("video")).toBe("video");
    for (const value of [undefined, "", "audio", "Document", ["document"], ["document", "video"]]) expect(materialTab(value), JSON.stringify(value)).toBe("video");
  });
});
