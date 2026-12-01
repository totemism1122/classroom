import { describe, expect, it } from "vitest";
import { mergeTemplateSchema } from "@/modules/sheets/schema";
import type { SheetColumn, TemplateSchema } from "@/modules/sheets/types";

const col = (key: string, extra: Partial<SheetColumn> & { type?: SheetColumn["type"] } = {}) =>
  ({ key, label: key.toUpperCase(), type: "text", ...extra }) as SheetColumn;
const schema = (columns: SheetColumn[], extra: Partial<TemplateSchema> = {}): TemplateSchema => ({
  version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 3, columns, ...extra,
});

function merged(prev: TemplateSchema, next: TemplateSchema, opts?: Parameters<typeof mergeTemplateSchema>[2]) {
  const r = mergeTemplateSchema(prev, next, opts);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}
function failed(prev: TemplateSchema, next: TemplateSchema, opts?: Parameters<typeof mergeTemplateSchema>[2]) {
  const r = mergeTemplateSchema(prev, next, opts);
  if (r.ok) throw new Error("통과하면 안 된다");
  return r.issues;
}

describe("mergeTemplateSchema", () => {
  it("version은 previous + 1이다(next.version은 무시)", () => {
    const m = merged(schema([col("a")], { version: 4 }), schema([col("a")], { version: 99 }));
    expect(m.schema.version).toBe(5);
  });
  it("next의 열 정의와 순서를 따르고 나머지 항목도 next 것을 쓴다", () => {
    const m = merged(schema([col("a"), col("b")]), schema([col("b", { label: "새" }), col("a")], { rowCount: 7 }));
    expect(m.schema.columns.map((c) => c.key)).toEqual(["b", "a"]);
    expect(m.schema.columns[0].label).toBe("새");
    expect(m.schema.rowCount).toBe(7);
  });
  it("next에 없는 열은 hidden으로 뒤에 남는다(데이터 보존)", () => {
    const m = merged(schema([col("a"), col("b"), col("c")]), schema([col("c"), col("a")]));
    expect(m.schema.columns.map((c) => [c.key, c.hidden ?? false])).toEqual([["c", false], ["a", false], ["b", true]]);
    expect(m.hidden).toEqual(["b"]);
  });
  it("이미 숨긴 열은 계속 숨겨져 남는다", () => {
    const m = merged(schema([col("a"), col("b", { hidden: true })]), schema([col("a")]));
    expect(m.schema.columns.map((c) => c.key)).toEqual(["a", "b"]);
    expect(m.schema.columns[1].hidden).toBe(true);
    expect(m.hidden).toEqual([]);
  });
  it("열 삭제 후 재추가: 같은 key·같은 유형이면 숨긴 열을 되살린다", () => {
    const v2 = merged(schema([col("a"), col("b")]), schema([col("a")]));
    const v3 = merged(v2.schema, schema([col("a"), col("b", { label: "다시" })]));
    expect(v3.schema.version).toBe(3);
    const b = v3.schema.columns.find((c) => c.key === "b")!;
    expect(b.hidden).toBeUndefined();
    expect(b.label).toBe("다시");
    expect(v3.restored).toEqual(["b"]);
  });
  it("숨긴 열의 key를 다른 유형으로 쓰면 거부(기존 데이터와 맞지 않음)", () => {
    const v2 = merged(schema([col("a"), col("b")]), schema([col("a")]));
    const i = failed(v2.schema, schema([col("a"), col("b", { type: "number" })]));
    expect(i[0].path).toBe("columns[1].type");
    expect(i[0].message).toContain("새 key");
  });
  it("보이는 열의 유형 변경은 거부, 같은 유형 안의 옵션 변경은 허용", () => {
    const prev = schema([col("a"), col("s", { type: "select", options: ["x", "y"] } as Partial<SheetColumn>)]);
    expect(failed(prev, schema([col("a", { type: "number" }), prev.columns[1]]))[0].path).toBe("columns[0].type");
    const m = merged(prev, schema([col("a"), col("s", { type: "select", options: ["x"] } as Partial<SheetColumn>)]));
    expect(m.schema.columns[1]).toMatchObject({ options: ["x"] });
  });
  it("teacherOnly를 바꾸면 거부(학생 입력과 교사 값은 저장 위치가 다르다)", () => {
    const prev = schema([col("a"), col("b")]);
    const i = failed(prev, schema([col("a", { teacherOnly: true }), col("b")]));
    expect(i[0].path).toBe("columns[0].teacherOnly");
    expect(i[0].message).toContain("A");
  });
  it("엔트리가 없으면(hasEntries: false) 유형·teacherOnly 변경과 열 삭제를 그대로 허용한다", () => {
    const prev = schema([col("a"), col("b")]);
    const m = merged(prev, schema([col("a", { type: "number", teacherOnly: true }), col("c")]), { hasEntries: false });
    expect(m.schema.columns.map((c) => c.key)).toEqual(["a", "c"]);
    expect(m.schema.columns[0]).toEqual({ key: "a", label: "A", type: "number", teacherOnly: true });
    expect(m.hidden).toEqual([]);
    // 숨겨 둔 열도 정리된다.
    const m2 = merged(schema([col("a"), col("z", { hidden: true })]), schema([col("a")]), { hasEntries: false });
    expect(m2.schema.columns.map((c) => c.key)).toEqual(["a"]);
  });
  it("mode 변경은 엔트리가 있으면 거부, 없으면 허용(결정 F)", () => {
    const prev = schema([col("a")]);
    const next = schema([col("a")], { mode: "portfolio", rowMode: "growable", rowCount: undefined });
    delete next.rowCount;
    expect(failed(prev, next)[0]).toMatchObject({ path: "mode" });
    expect(failed(prev, next)[0].message).toContain("복제");
    expect(merged(prev, next, { hasEntries: false }).schema.mode).toBe("portfolio");
  });
  it("엔트리가 있으면 rowCount 감소·가변→고정 거부, 증가·고정→가변 허용(결정 E)", () => {
    const fixed = schema([col("a")], { rowCount: 5 });
    expect(failed(fixed, schema([col("a")], { rowCount: 4 }))[0]).toMatchObject({ path: "rowCount" });
    expect(failed(fixed, schema([col("a")], { rowCount: 4 }))[0].message).toContain("복제");
    expect(merged(fixed, schema([col("a")], { rowCount: 5 })).schema.rowCount).toBe(5);
    expect(merged(fixed, schema([col("a")], { rowCount: 9 })).schema.rowCount).toBe(9);
    const grow = (): TemplateSchema => {
      const g = schema([col("a")], { rowMode: "growable" });
      delete g.rowCount;
      return g;
    };
    expect(merged(fixed, grow()).schema.rowMode).toBe("growable");
    expect(failed(grow(), fixed)[0]).toMatchObject({ path: "rowMode" });
    expect(merged(fixed, schema([col("a")], { rowCount: 2 }), { hasEntries: false }).schema.rowCount).toBe(2);
    expect(merged(grow(), fixed, { hasEntries: false }).schema.rowMode).toBe("fixed");
  });
  it("엔트리가 없을 때 required 열을 지우고 portfolio로 전환할 수 있다", () => {
    const prev = schema([col("a"), col("b", { required: true })]);
    const next = schema([col("a")], { mode: "portfolio", rowMode: "growable" });
    delete next.rowCount;
    const m = merged(prev, next, { hasEntries: false });
    expect(m.schema.columns).toHaveLength(1);
  });
  it("next가 hidden: true로 숨긴 열도 hidden 보고에 들어가고 required가 떨어진다", () => {
    const prev = schema([col("a"), col("b", { required: true })]);
    const m = merged(prev, schema([col("a"), col("b", { required: true, hidden: true })]));
    expect(m.hidden).toEqual(["b"]);
    expect(m.schema.columns[1]).toEqual({ key: "b", label: "B", type: "text", hidden: true });
    const m2 = merged(prev, schema([col("a")]));
    expect(m2.schema.columns[1].required).toBeUndefined();
  });
  it("숨긴 열 복원 시 teacherOnly가 다르면 거부", () => {
    const v2 = merged(schema([col("a"), col("b")]), schema([col("a")]));
    expect(failed(v2.schema, schema([col("a"), col("b", { teacherOnly: true })]))[0].path).toBe("columns[1].teacherOnly");
  });
  it("엔트리가 있는 가변 행 템플릿에서 학생 열을 모두 지우면 관찰기록 표 제약으로 거부, 고정 행이면 허용", () => {
    const t = (extra: Partial<SheetColumn>) => col("t", { type: "number", teacherOnly: true, ...extra });
    const g = (cols: SheetColumn[]) => {
      const x = schema(cols, { rowMode: "growable" });
      delete x.rowCount;
      return x;
    };
    expect(failed(g([col("a"), t({})]), g([t({})]))[0].code).toBe("observation_sheet_constraints");
    // 고정 행이어도 엔트리가 있으면 일반 표 → 관찰기록 표 전환은 표 종류 변경이라 거부(결정 F).
    const fixedPrev = schema([col("a"), t({})]);
    expect(failed(fixedPrev, schema([t({})]))[0]).toMatchObject({ code: "observation_change" });
    expect(failed(fixedPrev, schema([t({})]))[0].message).toContain("복제");
    // 엔트리가 없으면 허용.
    expect(merged(fixedPrev, schema([t({})]), { hasEntries: false }).schema.columns.map((c) => c.key)).toEqual(["t"]);
  });
  it("관찰기록 표에 학생 열을 추가하거나 숨긴 학생 열을 복원하면(엔트리 있음) 거부, 엔트리 없으면 허용", () => {
    const t = col("t", { type: "number", teacherOnly: true });
    const obs = schema([t]);
    expect(failed(obs, schema([t, col("a")]))[0].code).toBe("observation_change");
    expect(merged(obs, schema([t, col("a")]), { hasEntries: false }).schema.columns).toHaveLength(2);
    // 일반 표에서 학생 열을 hidden으로만 남겨도 같은 전환이다. 반대로 숨긴 학생 열 복원은 관찰기록 표 → 일반 표다.
    const hiddenA = schema([t, col("a", { hidden: true })]);
    expect(failed(hiddenA, schema([t, col("a")]))[0].code).toBe("observation_change");
    expect(failed(schema([col("a"), t]), schema([col("a", { hidden: true }), t]))[0].code).toBe("observation_change");
  });
  it("병합 결과도 스키마 규칙을 지킨다(숨긴 열 포함 열 상한)", () => {
    const many = Array.from({ length: 60 }, (_, n) => col(`c${n}`));
    const i = failed(schema(many), schema([col("n1")]));
    expect(i[0].path).toBe("columns");
  });
  it("previous·next를 바꾸지 않는다", () => {
    const prev = schema([col("a"), col("b")]);
    const next = schema([col("a")]);
    const snap = JSON.stringify([prev, next]);
    merged(prev, next);
    expect(JSON.stringify([prev, next])).toBe(snap);
  });
});
