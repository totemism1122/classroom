import { describe, expect, it } from "vitest";
import { buildSchema, checkEditorState, groupIssues, isDirty, newColumnDraft, presetsLoss, schemaKeys, toEditorState } from "@/modules/sheets/draft";
import type { TemplateSchema } from "@/modules/sheets/types";

const SAVED: TemplateSchema = {
  version: 3,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 4,
  columns: [
    { key: "memo", label: "메모", type: "text", width: 200, required: true },
    { key: "pick", label: "고르기", type: "select", options: ["가", "나"] },
    { key: "score", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
    { key: "gone", label: "삭제한 열", type: "text", hidden: true },
  ],
  export: { sheetName: "수행평가" },
};

describe("편집 상태 변환", () => {
  it("저장된 문서에서 숨긴 열을 빼고 문자열 입력으로 바꾼다", () => {
    const state = toEditorState("표", SAVED);
    expect(state.columns.map((c) => c.key)).toEqual(["memo", "pick", "score"]);
    expect(state.columns[1]).toMatchObject({ options: "가\n나", saved: true });
    expect(state.columns[2]).toMatchObject({ min: "0", max: "10", teacherOnly: true });
    expect(state.rowCount).toBe("4");
  });

  it("그대로 되돌리면 같은 문서가 되고(숨긴 열은 서버가 병합) 저장된 export를 보존한다", () => {
    const built = buildSchema(toEditorState("표", SAVED), SAVED);
    expect(built).toMatchObject({ version: 3, mode: "assessment", rowMode: "fixed", rowCount: 4, export: { sheetName: "수행평가" } });
    expect((built.columns as { key: string }[]).map((c) => c.key)).toEqual(["memo", "pick", "score"]);
  });

  it("새 열의 key는 숨긴 열을 포함해 겹치지 않는다", () => {
    const draft = newColumnDraft(schemaKeys(SAVED));
    expect(draft.key).toMatch(/^c[0-9a-z]{6}$/);
    expect(draft.saved).toBe(false);
    // 첫 무작위 값이 이미 쓰인 key와 같으면 다시 뽑는다
    const values = [0, 0, 0.5];
    const taken = newColumnDraft([newColumnDraft([], () => 0).key], () => values.shift() ?? 0.9);
    expect(taken.key).not.toBe(newColumnDraft([], () => 0).key);
    expect(values).toEqual([]);
  });

  it("유형에 맞지 않는 입력·교사 전용의 필수·포트폴리오의 필수는 문서에 싣지 않는다", () => {
    const state = toEditorState("표", SAVED);
    state.columns[0] = { ...state.columns[0], type: "number", options: "a", min: "1", max: "", teacherOnly: true };
    const [first] = buildSchema(state, SAVED).columns as Record<string, unknown>[];
    expect(first).toEqual({ key: "memo", label: "메모", type: "number", width: 200, teacherOnly: true, min: 1 });
    const portfolio = { ...toEditorState("표", SAVED), mode: "portfolio" as const, rowMode: "growable" as const };
    const cols = buildSchema(portfolio, SAVED).columns as Record<string, unknown>[];
    expect(cols[0]).not.toHaveProperty("required");
    expect(buildSchema(portfolio, SAVED)).not.toHaveProperty("rowCount");
  });

  it("isDirty는 제목·열·행 설정 변화를 잡고 saved 표시만 다르면 같다고 본다", () => {
    const state = toEditorState("표", SAVED);
    expect(isDirty(state, "표", SAVED)).toBe(false);
    expect(isDirty({ ...state, title: "다른 표" }, "표", SAVED)).toBe(true);
    expect(isDirty({ ...state, rowCount: "5" }, "표", SAVED)).toBe(true);
    expect(isDirty({ ...state, columns: [...state.columns, newColumnDraft([])] }, "표", SAVED)).toBe(true);
  });
});

describe("저장 전 검사", () => {
  it("올바른 편집은 오류가 없다", () => {
    expect(checkEditorState(toEditorState("표", SAVED), SAVED, true)).toEqual([]);
  });

  it("문서 오류는 열 인덱스가 편집 상태의 열 순서와 같다", () => {
    const state = toEditorState("표", SAVED);
    state.columns[1] = { ...state.columns[1], options: "" };
    state.columns.push({ ...newColumnDraft(schemaKeys(SAVED)), label: "" });
    const { byColumn, general } = groupIssues(checkEditorState(state, SAVED, true));
    expect(general).toEqual([]);
    expect([...byColumn.keys()].sort()).toEqual([1, 3]);
  });

  it("학생 기록이 있을 때만 행 수 감소·mode 변경을 막는다(열 밖 오류로 묶인다)", () => {
    const state = { ...toEditorState("표", SAVED), rowCount: "2" };
    expect(groupIssues(checkEditorState(state, SAVED, true)).general[0]).toContain("행 수");
    expect(checkEditorState(state, SAVED, false)).toEqual([]);
    const portfolio = { ...toEditorState("표", SAVED), mode: "portfolio" as const, rowMode: "growable" as const };
    expect(checkEditorState(portfolio, SAVED, true).map((i) => i.code)).toContain("mode_change");
  });

  it("학생 기록이 있으면 저장된 열의 유형 변경을 막는다", () => {
    const state = toEditorState("표", SAVED);
    state.columns[0] = { ...state.columns[0], type: "long_text" };
    const issues = checkEditorState(state, SAVED, true);
    expect(issues.map((i) => i.path)).toEqual(["columns[0].type"]);
    expect(checkEditorState(state, SAVED, false)).toEqual([]);
  });

  it("행 수가 비었거나 숫자가 아니면 rowCount 오류", () => {
    const state = { ...toEditorState("표", SAVED), rowCount: "" };
    expect(checkEditorState(state, SAVED, false).map((i) => i.path)).toContain("rowCount");
    const nan = toEditorState("표", SAVED);
    nan.columns[2] = { ...nan.columns[2], min: "abc" };
    expect(checkEditorState(nan, SAVED, false).map((i) => i.path)).toContain("columns[2].min");
  });
});

describe("행별 지정 문항(사용자 결정 T)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  const WITH: TemplateSchema = { ...SAVED, rowCount: 3, columns: [{ key: "ref", label: "문항", type: "problem_ref", presets: { r1: A, r3: B } }, { key: "memo", label: "메모", type: "text" }] };
  const columnsOf = (built: Record<string, unknown>) => built.columns as { key: string; presets?: Record<string, string> }[];

  it("저장된 지정을 편집 상태로 옮기고 그대로 되돌리면 같은 문서가 된다(수정 없음 = dirty 아님)", () => {
    const state = toEditorState("표", WITH);
    expect(state.columns[0].presets).toEqual({ r1: A, r3: B });
    expect(columnsOf(buildSchema(state, WITH))[0].presets).toEqual({ r1: A, r3: B });
    expect(isDirty(state, "표", WITH)).toBe(false);
    state.columns[0].presets = { r1: A };
    expect(isDirty(state, "표", WITH)).toBe(true);
  });

  it("가변 행·포트폴리오로 바꾸면 지정은 문서에서 빠진다(오류 없이)", () => {
    const state = { ...toEditorState("표", WITH), rowMode: "growable" as const, rowCount: "" };
    expect(columnsOf(buildSchema(state, WITH))[0]).not.toHaveProperty("presets");
    expect(checkEditorState(state, WITH, false)).toEqual([]);
  });

  it("행 수를 줄이면 없어진 행의 지정은 문서에서 빠진다", () => {
    const state = { ...toEditorState("표", WITH), rowCount: "2" };
    expect(columnsOf(buildSchema(state, WITH))[0].presets).toEqual({ r1: A });
    expect(checkEditorState(state, WITH, false)).toEqual([]);
  });

  it("학생 기록이 있으면 지정 변경은 그 열 옆에 오류로 나온다", () => {
    const state = toEditorState("표", WITH);
    state.columns[0].presets = { r1: B, r3: B };
    expect(checkEditorState(state, WITH, true)[0]).toMatchObject({ path: "columns[0].presets", code: "presets_change" });
    expect(checkEditorState(state, WITH, false)).toEqual([]);
  });
});

describe("저장하면 사라질 지정 문항 안내", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const WITH: TemplateSchema = { ...SAVED, rowCount: 4, columns: [{ key: "ref", label: "문항", type: "problem_ref", presets: { r1: A, r3: A, r4: A } }, { key: "memo", label: "메모", type: "text" }] };
  it("행 수를 줄이면 이후 행의 지정 수를, 행 방식을 바꾸면 전체를 알린다. 영향이 없으면 null", () => {
    const state = toEditorState("표", WITH);
    expect(presetsLoss(state)).toBeNull();
    expect(presetsLoss({ ...state, rowCount: "2" })).toMatchObject({ count: 2, message: "2행 이후의 지정 문항 2개는 저장하면 사라집니다." });
    expect(presetsLoss({ ...state, rowMode: "growable", rowCount: "" })?.count).toBe(3);
    expect(presetsLoss(toEditorState("표", SAVED))).toBeNull();
  });
});

describe("제출 확인 문구(ADR 0036)", () => {
  const WITH: TemplateSchema = { ...SAVED, mode: "assessment", submitMessage: "이름 확인" };

  it("저장된 문구를 편집 상태로 옮기고, 고치면 바뀐 것으로 본다. 비우면 보내지 않는다", () => {
    const state = toEditorState("표", WITH);
    expect(state.submitMessage).toBe("이름 확인");
    expect(isDirty(state, "표", WITH)).toBe(false);
    expect(isDirty({ ...state, submitMessage: "다른 말" }, "표", WITH)).toBe(true);
    expect(buildSchema(state, WITH).submitMessage).toBe("이름 확인");
    expect(buildSchema({ ...state, submitMessage: "  " }, WITH)).not.toHaveProperty("submitMessage");
  });

  it("포트폴리오로 바꾸면 빼고 보낸다", () => {
    expect(buildSchema({ ...toEditorState("표", WITH), mode: "portfolio" }, WITH)).not.toHaveProperty("submitMessage");
  });
});
