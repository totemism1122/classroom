import { describe, expect, it } from "vitest";
import { courseLabel, formatFileSize, formatSeoulDateTime, studentLabel, formatDeadline, formatRemaining } from "@/lib/format";

describe("formatFileSize", () => {
  it("1024 단위로 줄이고 10 미만은 소수 한 자리", () => {
    expect(formatFileSize(0)).toBe("0B");
    expect(formatFileSize(1023)).toBe("1023B");
    expect(formatFileSize(1536)).toBe("1.5KB");
    expect(formatFileSize(25 * 1024)).toBe("25KB");
    expect(formatFileSize(3 * 1024 * 1024)).toBe("3.0MB");
    expect(formatFileSize(49 * 1024 * 1024)).toBe("49MB");
  });

  it("잘못된 값은 -", () => {
    expect(formatFileSize(-1)).toBe("-");
    expect(formatFileSize(Number.NaN)).toBe("-");
  });
});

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

describe("studentLabel", () => {
  it("번호와 이름을 붙인다", () => {
    expect(studentLabel({ number: 7, name: "홍길동" })).toBe("7번 홍길동");
  });

  it("이름이 없으면(null·빈 문자열) 번호만", () => {
    expect(studentLabel({ number: 7, name: null })).toBe("7번");
    expect(studentLabel({ number: 7, name: "" })).toBe("7번");
  });
});

describe("과제 마감 표시", () => {
  it("한국 날짜·시각과 남은 시간", () => {
    expect(formatDeadline("2027-04-12T01:00:00.000Z")).toBe("4월 12일 10:00");
    expect(formatRemaining(2 * 86_400_000 + 3 * 3_600_000)).toBe("2일 3시간");
    expect(formatRemaining(3 * 3_600_000 + 5 * 60_000)).toBe("3시간 5분");
    expect(formatRemaining(249_000)).toBe("4분 9초");
    expect(formatRemaining(-1)).toBe("0초");
  });
});
