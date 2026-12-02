import { describe, expect, it } from "vitest";
import { presetProblemId, findMissingRequired } from "@/modules/sheets/cells";
import { dropInvalidChanges } from "@/modules/sheets/client/validate";
import { emptyChanges, setCell } from "@/modules/sheets/client/changes";
import { checkEntryChanges, type EntryChanges } from "@/modules/sheets/entry-changes";
import { applyPresets, problemRefIds } from "@/modules/sheets/problem-cells";
import { checkEditorState, groupIssues, toEditorState } from "@/modules/sheets/draft";
import { mergeTemplateSchema, parseTemplateSchema } from "@/modules/sheets/schema";
import { toStudentTemplate } from "@/modules/sheets/templates";
import type { SheetColumn, TemplateSchema } from "@/modules/sheets/types";

// 행별 문항 미리 지정(ADR 0022 결정 T): 스키마 검증·병합, 학생 쓰기 거부, 덧씌움, 필수 열.

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

const doc = (presets: unknown, over: Record<string, unknown> = {}) => ({
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 3,
  columns: [
    { key: "problem", label: "문항", type: "problem_ref", ...(presets === undefined ? {} : { presets }) },
    { key: "attempt", label: "풀이", type: "long_text", required: true },
  ],
  ...over,
});
const parsed = (input: unknown): TemplateSchema => {
  const r = parseTemplateSchema(input);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
};
const issuesOf = (input: unknown) => {
  const r = parseTemplateSchema(input);
  if (r.ok) throw new Error("통과하면 안 된다");
  return r.issues;
};
const presetsOf = (schema: TemplateSchema) => (schema.columns[0] as Extract<SheetColumn, { type: "problem_ref" }>).presets;

describe("parseTemplateSchema presets", () => {
  it("고정 행의 행 id와 문항 uuid를 받고 소문자로 정규화한다", () => {
    expect(presetsOf(parsed(doc({ r1: A.toUpperCase(), r3: B })))).toEqual({ r1: A, r3: B });
  });
  it("빈 presets는 문서에서 뺀다", () => {
    expect(presetsOf(parsed(doc({})))).toBeUndefined();
  });
  it("행 범위 밖·잘못된 행 id·잘못된 문항 id는 열 옆 path로 거부한다", () => {
    expect(issuesOf(doc({ r4: A }))[0]).toMatchObject({ path: "columns[0].presets.r4", code: "invalid_preset_row" });
    expect(issuesOf(doc({ r0: A }))[0].code).toBe("invalid_preset_row");
    expect(issuesOf(doc({ row1: A }))[0].code).toBe("invalid_preset_row");
    expect(issuesOf(doc({ r1: "abc" }))[0]).toMatchObject({ path: "columns[0].presets.r1", code: "invalid_preset_problem" });
    expect(issuesOf(doc({ r1: 5 }))[0].code).toBe("invalid_preset_problem");
    expect(issuesOf(doc([A]))[0].code).toBe("invalid_presets");
  });
  it("가변 행·포트폴리오에서는 거부한다", () => {
    const growable = doc({ r1: A }, { rowMode: "growable", rowCount: undefined });
    expect(issuesOf(growable)[0]).toMatchObject({ code: "presets_not_allowed" });
    const portfolio = doc({ r1: A }, { mode: "portfolio", rowMode: "growable", rowCount: undefined });
    expect(issuesOf(portfolio).some((i) => i.code === "presets_not_allowed")).toBe(true);
  });
  it("problem_ref가 아닌 열의 presets는 모르는 키다", () => {
    const bad = doc(undefined, { columns: [{ key: "a", label: "A", type: "text", presets: { r1: A } }] });
    expect(issuesOf(bad)[0].code).toBe("unknown_key");
  });
});

describe("mergeTemplateSchema presets", () => {
  const prev = parsed(doc({ r1: A }));
  it("엔트리가 없으면 지정을 자유롭게 바꾼다", () => {
    const r = mergeTemplateSchema(prev, parsed(doc({ r2: B })), { hasEntries: false });
    expect(r.ok && presetsOf(r.value.schema)).toEqual({ r2: B });
  });
  it("엔트리가 있으면 추가·변경·삭제를 거부한다", () => {
    for (const next of [doc({ r1: B }), doc({ r1: A, r2: B }), doc(undefined)]) {
      const r = mergeTemplateSchema(prev, parsed(next), { hasEntries: true });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issues[0]).toMatchObject({ path: "columns[0].presets", code: "presets_change" });
    }
  });
  it("엔트리가 있어도 지정이 같으면 통과하고 새 열의 지정은 거부한다", () => {
    expect(mergeTemplateSchema(prev, parsed(doc({ r1: A })), { hasEntries: true }).ok).toBe(true);
    const withNew = parsed(doc({ r1: A }, { columns: [...doc({ r1: A }).columns, { key: "p2", label: "두 번째", type: "problem_ref", presets: { r2: B } }] }));
    const r = mergeTemplateSchema(prev, withNew, { hasEntries: true });
    expect(r.ok).toBe(false);
  });
  it("엔트리가 있는 템플릿에서 열을 지우면 지정도 숨긴 열에 남는다", () => {
    const r = mergeTemplateSchema(prev, parsed(doc(undefined, { columns: [{ key: "attempt", label: "풀이", type: "long_text" }] })), { hasEntries: true });
    expect(r.ok && presetsOf({ ...r.value.schema, columns: r.value.schema.columns.filter((c) => c.key === "problem") })).toEqual({ r1: A });
  });
  it("행 수를 줄여 지정한 행이 없어지면 거부한다", () => {
    const shorter = doc({ r3: A }, { rowCount: 2 });
    expect(issuesOf(shorter)[0].code).toBe("invalid_preset_row");
  });
});

describe("지정 칸 쓰기·필수·덧씌움", () => {
  const schema = parsed(doc({ r1: A }));
  const body = (cells: EntryChanges["cells"]): EntryChanges => ({ cells, rows: { add: [], remove: [], order: [] } });

  it("presetProblemId는 지정된 칸만 문항 id를 준다", () => {
    const [problem, attempt] = schema.columns;
    expect(presetProblemId(problem, "r1")).toBe(A);
    expect(presetProblemId(problem, "r2")).toBeUndefined();
    expect(presetProblemId(attempt, "r1")).toBeUndefined();
    expect(presetProblemId(problem, "constructor")).toBeUndefined();
  });
  it("학생이 지정 칸을 쓰면(지움 포함) 400, 다른 칸은 통과", () => {
    expect(() => checkEntryChanges(schema, body([{ rowId: "r1", key: "problem", value: { id: B } }]))).toThrowError(/선생님이 정한 문항/);
    expect(() => checkEntryChanges(schema, body([{ rowId: "r1", key: "problem", value: null }]))).toThrowError(/선생님이 정한 문항/);
    expect(() => checkEntryChanges(schema, body([{ rowId: "r2", key: "problem", value: { id: B } }]))).not.toThrow();
    expect(() => checkEntryChanges(schema, body([{ rowId: "r1", key: "attempt", value: "풀이" }]))).not.toThrow();
  });
  it("필수 열 검사는 지정 칸을 채워진 것으로 본다", () => {
    const required = parsed(doc({ r1: A }, { columns: [{ key: "problem", label: "문항", type: "problem_ref", required: true, presets: { r1: A } }, { key: "attempt", label: "풀이", type: "long_text" }] }));
    const missing = findMissingRequired(required, {});
    expect(missing.map((m) => m.rowId)).toEqual(["r2", "r3"]);
  });
  it("applyPresets는 저장하지 않은 지정을 행에 얹고 저장된 값은 지정이 이긴다", () => {
    const data = applyPresets(schema, { rows: [{ id: "r2", cells: { attempt: "x" } }, { id: "r1", cells: { problem: { id: B }, attempt: "y" } }] });
    expect(data.rows).toEqual([
      { id: "r1", cells: { problem: { id: A }, attempt: "y" } },
      { id: "r2", cells: { attempt: "x" } },
    ]);
    expect(applyPresets(schema, {}).rows).toEqual([{ id: "r1", cells: { problem: { id: A } } }]);
  });
  it("hidden 열과 지정 없는 표는 덧씌우지 않는다", () => {
    const hidden = parsed(doc(undefined, { columns: [{ key: "problem", label: "문항", type: "problem_ref", hidden: true, presets: { r1: A } }, { key: "a", label: "A", type: "text" }] }));
    expect(applyPresets(hidden, {})).toEqual({});
    expect(problemRefIds(hidden, [])).toEqual([]);
  });
  it("problemRefIds는 지정 문항 id를 데이터 없이도 모은다", () => {
    expect(problemRefIds(schema, [])).toEqual([A]);
    expect(problemRefIds(schema, [{ rows: [{ id: "r2", cells: { problem: { id: B } } }] }]).sort()).toEqual([A, B]);
  });
  it("학생에게 주는 템플릿 열에 presets가 실린다", () => {
    const student = toStudentTemplate({ id: "t", title: "표", schemaJson: schema });
    expect(presetsOf({ ...schema, columns: student.columns })).toEqual({ r1: A });
  });
  it("클라이언트 재검증은 지정 칸 변경만 떼어 낸다", () => {
    const student = toStudentTemplate({ id: "t", title: "표", schemaJson: schema });
    let p = setCell(emptyChanges(), "r1", "problem", { id: B });
    p = setCell(p, "r2", "problem", { id: B });
    p = setCell(p, "r1", "attempt", "풀이");
    const r = dropInvalidChanges(student, p);
    expect(r.changes.cells).toEqual({ r2: { problem: { id: B } }, r1: { attempt: "풀이" } });
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toMatchObject({ rowId: "r1", key: "problem", reason: expect.stringContaining("선생님이 정한 문항") });
  });
});

describe("고정 → 가변 전환과 숨긴 열의 지정(재현)", () => {
  const hiddenPreset = parsed(doc(undefined, { columns: [{ key: "memo", label: "메모", type: "text" }, { key: "ref", label: "문항", type: "problem_ref", hidden: true, presets: { r1: A } }] }));

  it("엔트리가 있으면 row_mode_change(rowMode path)이고 편집기에서는 표 전체 오류로 보인다", () => {
    const state = { ...toEditorState("표", hiddenPreset), rowMode: "growable" as const, rowCount: "" };
    const issues = checkEditorState(state, hiddenPreset, true);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: "rowMode", code: "row_mode_change" });
    expect(issues[0].message).toContain("지정 문항이 있는 표는 가변 행으로 바꿀 수 없습니다");
    expect(groupIssues(issues, state.columns.length).general).toEqual([issues[0].message]);
  });
  it("보이지 않는 열 인덱스의 오류는 표 전체 오류로 떨어진다", () => {
    const issue = { path: "columns[3].presets", code: "x", message: "숨긴 열 오류" };
    expect(groupIssues([issue], 1)).toEqual({ byColumn: new Map(), general: ["숨긴 열 오류"] });
    expect(groupIssues([issue], 4).byColumn.get(3)).toEqual(["숨긴 열 오류"]);
  });
  it("보이는 지정 열도 같은 오류로 거부하고 엔트리가 없으면 허용한다", () => {
    const visible = parsed(doc({ r1: A }));
    const next = parsed({ ...doc(undefined), rowMode: "growable", rowCount: undefined });
    const r = mergeTemplateSchema(visible, next, { hasEntries: true });
    expect(!r.ok && r.issues.map((i) => i.code)).toEqual(["row_mode_change"]);
    expect(mergeTemplateSchema(visible, next, { hasEntries: false }).ok).toBe(true);
  });
  it("행 수가 틀리면 지정 행 범위는 따로 검사하지 않는다", () => {
    expect(issuesOf(doc({ r9: A }, { rowCount: "x" })).map((i) => i.code)).toEqual(["invalid_row_count"]);
  });
});
