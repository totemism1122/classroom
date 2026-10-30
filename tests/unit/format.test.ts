import { describe, expect, it } from "vitest";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";

describe("formatSeoulDateTime", () => {
  it("UTC 시각을 서울 시각으로 보여 준다(날짜가 넘어가는 경우 포함)", () => {
    expect(formatSeoulDateTime("2026-10-30T15:30:00.000Z")).toBe("2026-10-31 00:30");
    expect(formatSeoulDateTime("2026-10-31T03:05:00.000Z")).toBe("2026-10-31 12:05");
  });

  it("없거나 잘못된 값은 -", () => {
    expect(formatSeoulDateTime(null)).toBe("-");
    expect(formatSeoulDateTime("not-a-date")).toBe("-");
  });
});

describe("courseLabel", () => {
  it("과목 학년 반", () => {
    expect(courseLabel({ subject: "수학", grade: 1, classNo: 3 })).toBe("수학 1학년 3반");
  });
});
