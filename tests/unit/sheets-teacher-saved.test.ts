import { describe, expect, it } from "vitest";
import { teacherChangesSaved } from "@/modules/sheets/teacher-saved";

// 이슈 363: 답을 못 받은 점수 저장은 다시 읽은 값이 보낸 값과 모두 같을 때만 성공이다.
const entry = { score: 7.5, teacher: { cells: { r1: { opinion: "좋음", pt: 3, done: false } } } };
const cell = (key: string, value: unknown, rowId = "r1") => ({ rowId, key, value });

describe("teacherChangesSaved", () => {
  it("보낸 교사 열 값과 총점이 모두 같으면 저장된 것이다", () => {
    expect(teacherChangesSaved(entry, { cells: [cell("opinion", "좋음"), cell("pt", 3), cell("done", false)], score: 7.5 })).toBe(true);
  });
  it("보내지 않은 항목은 보지 않는다", () => {
    expect(teacherChangesSaved(entry, { cells: [cell("pt", 3)] })).toBe(true);
    expect(teacherChangesSaved(entry, { score: 7.5 })).toBe(true);
  });
  it("하나라도 다르면 저장되지 않은 것이다", () => {
    expect(teacherChangesSaved(entry, { cells: [cell("opinion", "좋음"), cell("pt", 4)] })).toBe(false);
    expect(teacherChangesSaved(entry, { cells: [cell("pt", 3)], score: 8 })).toBe(false);
    expect(teacherChangesSaved(entry, { score: null })).toBe(false);
  });
  it("지움(null)은 서버에 값이 없는 것과 같다", () => {
    expect(teacherChangesSaved(entry, { cells: [cell("memo", null), cell("opinion", null, "r2")] })).toBe(true);
    expect(teacherChangesSaved(entry, { cells: [cell("opinion", null)] })).toBe(false);
    expect(teacherChangesSaved({ score: null, teacher: { cells: {} } }, { score: null })).toBe(true);
  });
  it("총점은 서버처럼 소수 둘째 자리로 맞춰 본다", () => {
    expect(teacherChangesSaved(entry, { score: 7.500000001 })).toBe(true);
  });
});
