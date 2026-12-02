import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { parseNoteCreate, parseNotePatch, parseTeacherChanges } from "@/modules/sheets/teacher-input";
import { statusLabel } from "@/modules/sheets/teacher-entries";

// 교사 쓰기·메모 본문의 모양 검사와 상태 문구(이슈 111). 열·행의 의미 검사는 tests/db/teacher-grading.test.ts가 맡는다.
const bad = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
    return;
  }
  throw new Error("400이어야 한다");
};

describe("parseTeacherChanges", () => {
  it("셀과 점수를 받고, 점수 null은 지움·생략은 그대로다", () => {
    expect(parseTeacherChanges({ cells: [{ rowId: "r1", key: "a", value: 1 }], score: 12.5 })).toMatchObject({ score: 12.5, cells: [{ rowId: "r1", key: "a", value: 1 }] });
    expect(parseTeacherChanges({ score: null }).score).toBeNull();
    expect(parseTeacherChanges({ cells: [{ rowId: "r1", key: "a", value: null }] }).score).toBeUndefined();
  });

  it("행 연산·빈 본문·범위 밖·소수 셋째 자리·문자열 점수는 400", () => {
    for (const body of [{}, { cells: [] }, { rows: { add: [] } }, { score: -0.01 }, { score: 100000 }, { score: 1.005 }, { score: "3" }, { score: Number.NaN }, { extra: 1, score: 1 }]) bad(() => parseTeacherChanges(body));
  });
});

describe("메모 본문", () => {
  it("1~2000자, 공백만·초과·문자열 아님·알 수 없는 항목은 400", () => {
    expect(parseNoteCreate({ rowId: "r1", key: "a", body: "가".repeat(2000) }).body).toHaveLength(2000);
    expect(parseNotePatch({ body: " 메모 " }).body).toBe(" 메모 ");
    for (const body of ["", "  ", "가".repeat(2001), 3, null, "\u0000"]) bad(() => parseNotePatch({ body }));
    bad(() => parseNoteCreate({ rowId: 1, key: "a", body: "x" }));
    bad(() => parseNoteCreate({ rowId: "r1", key: "a", body: "x", more: 1 }));
  });
});

describe("statusLabel", () => {
  it("일반 표·포트폴리오·관찰기록 표의 문구(ADR 0022 2절)", () => {
    expect(["empty", "draft", "submitted", "graded"].map((s) => statusLabel("assessment", false, s as never))).toEqual(["미작성", "미제출(임시저장)", "제출", "채점 완료"]);
    expect(statusLabel("portfolio", false, "draft")).toBe("작성 중");
    expect(["empty", "draft", "graded"].map((s) => statusLabel("assessment", true, s as never))).toEqual(["기록 없음", "기록 중", "기록 완료"]);
  });
});
