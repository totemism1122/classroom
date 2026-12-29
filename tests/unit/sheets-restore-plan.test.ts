import { describe, expect, it } from "vitest";
import { canonical } from "@/modules/sheets/canonical";
import { checkEntryChanges } from "@/modules/sheets/entry-changes";
import type { ProblemStates } from "@/modules/sheets/problem-cells";
import { planRestore } from "@/modules/sheets/restore-plan";
import { LIMITS, type EntryData, type SheetColumn, type TemplateSchema } from "@/modules/sheets/types";

// ADR 0035 3절(이슈 259): 저장본과 지금 표의 차이.

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const HIDDEN_P = "33333333-3333-4333-8333-333333333333";
const PHOTO = "44444444-4444-4444-8444-444444444444";
const columns: SheetColumn[] = [
  { key: "memo", label: "소감", type: "long_text" },
  { key: "grade", label: "등급", type: "select", options: ["A", "B"] },
  { key: "q", label: "문항", type: "problem_ref" },
  { key: "photo", label: "사진", type: "image" },
  { key: "old", label: "지운 열", type: "text", hidden: true },
  { key: "score", label: "교사 칸", type: "number", teacherOnly: true },
];
const growable: TemplateSchema = { version: 1, mode: "portfolio", layout: "rows", rowMode: "growable", columns };
const fixed: TemplateSchema = { ...growable, mode: "assessment", rowMode: "fixed", rowCount: 3 };
const placement = (published: boolean) => ({ published, unitId: "u", difficulty: "low" as const, summary: "요약" });
const states: ProblemStates = new Map([[P1, placement(true)], [P2, placement(true)], [HIDDEN_P, placement(false)]]);
const data = (...rows: [string, Record<string, unknown>][]): EntryData => ({ rows: rows.map(([id, cells]) => ({ id, cells })) });
const plan = (current: EntryData, target: EntryData, schema = growable, attached: string[] = []) => planRestore(schema, current, target, states, new Set(attached));

describe("planRestore", () => {
  it("다른 칸은 저장본 값으로, 저장본에 없는 칸은 null로 지우고, 만든 변경은 저장의 검사를 통과한다", () => {
    const p = plan(data(["a", { memo: "지금", grade: "A" }]), data(["a", { memo: "전" }]));
    expect(p.changes.cells).toEqual([{ rowId: "a", key: "memo", value: "전" }, { rowId: "a", key: "grade", value: null }]);
    expect(p.result).toEqual(data(["a", { memo: "전" }]));
    expect(() => checkEntryChanges(growable, p.changes)).not.toThrow();
    expect(p.skipped).toEqual([]);
  });

  it("문항 칸은 id로만 비교한다", () => {
    const p = plan(data(["a", { q: { id: P1, summary: "새 요약" } }]), data(["a", { q: { id: P1, summary: "옛 요약" } }]));
    expect(p.changes).toEqual({ cells: [], rows: { add: [], remove: [], order: [] } });
  });

  it("다시 넣을 수 없는 지금 값은 그대로 두고 알리며, 저장본의 넣을 수 없는 값도 넣지 않는다", () => {
    const p = plan(data(["a", { grade: "C", q: { id: HIDDEN_P, summary: "s" }, memo: "지금" }], ["b", { grade: "A" }]), data(["a", { grade: "A", q: { id: P2, summary: "s" }, memo: "전" }], ["b", { grade: "Z" }]));
    expect(p.changes.cells).toEqual([{ rowId: "a", key: "memo", value: "전" }]);
    expect(p.skipped.map((s) => [s.rowNumber, s.label])).toEqual([[1, "등급"], [1, "문항"], [2, "등급"]]);
  });

  it("사진 칸, 숨긴 열, 교사 칸은 건드리지 않는다", () => {
    const p = plan(data(["a", { photo: [PHOTO], old: "숨김", score: 3 }]), data(["a", { photo: [], old: "옛 숨김", score: 1 }]), growable, ["a"]);
    expect(p.changes.cells).toEqual([]);
    expect(p.rowNotes).toEqual({ a: "photo" });
    expect(p.skipped).toEqual([]);
  });

  it("저장본에 없는 행은 지우되, 넣을 수 없는 값·숨긴 열의 값·첨부가 있는 행은 남긴다", () => {
    const current = data(["gone", { memo: "1" }], ["value", { grade: "C" }], ["hidden", { old: "x" }], ["file", { memo: "2" }], ["stay", { memo: "3" }]);
    const p = plan(current, data(["stay", { memo: "3" }]), growable, ["file"]);
    expect(p.changes.rows.remove).toEqual(["gone"]);
    expect(p.changes.cells).toEqual([]);
    expect(p.rowNotes).toEqual({ value: "kept", hidden: "kept", file: "kept" });
    expect(p.result.rows!.map((r) => r.id)).toEqual(["stay", "value", "hidden", "file"]); // 저장본의 순서가 먼저, 남긴 행은 뒤
  });

  it("없어진 행은 같은 id로 저장본의 순서에 다시 만든다(사진이 있었으면 알린다)", () => {
    const p = plan(data(["b", { memo: "2" }]), data(["a", { memo: "1", photo: [PHOTO] }], ["b", { memo: "2" }], ["c", {}]));
    expect(p.changes.rows.add).toEqual(["a", "c"]);
    expect(p.result).toEqual(data(["a", { memo: "1" }], ["b", { memo: "2" }], ["c", {}]));
    expect(p.rowNotes).toEqual({ a: "recreated" });
  });

  it("고정 행은 행 연산 없이 칸만 지우고, 지금 양식에 없는 행 id는 건너뛴다", () => {
    const p = plan(data(["r1", { memo: "1" }], ["r2", { memo: "2" }]), data(["r2", { memo: "전" }], ["r9", { memo: "x" }]), fixed);
    expect(p.changes.rows).toEqual({ add: [], remove: [], order: [] });
    expect(p.result).toEqual(data(["r2", { memo: "전" }]));
  });

  it("직전 내용으로 다시 되돌리면 원래와 같다(넣을 수 없는 값·숨긴 열·비공개 문항·행 순서)", () => {
    const before = data(["b", { memo: "둘", grade: "C" }], ["a", { memo: "하나", q: { id: HIDDEN_P, summary: "s" } }], ["h", { old: "x" }], ["n", { memo: "새 행" }]);
    const target = data(["a", { memo: "옛", grade: "B" }], ["b", { memo: "옛 둘" }], ["z", { memo: "지운 행" }]);
    const after = plan(before, target).result;
    const back = plan(after, before).result;
    expect(canonical(back)).toEqual(canonical(before));
  });

  it("500행과 1MiB를 넘으면 알린다", () => {
    const rows = (n: number, prefix: string, memo = "x"): [string, Record<string, unknown>][] => Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { memo }]);
    const many = plan(data(...rows(10, "k")), data(...rows(LIMITS.growableRows, "t")), growable, Array.from({ length: 10 }, (_, i) => `k${i}`));
    expect(many).toMatchObject({ tooManyRows: true, tooLarge: false });
    expect(plan(data(), data(...rows(300, "t", "가".repeat(2000)))).tooLarge).toBe(true);
    expect(plan(data(), data(["a", { memo: "x" }]))).toMatchObject({ tooManyRows: false, tooLarge: false });
  });
});

describe("planRestore의 미리 보기 요약", () => {
  it("지워지는 행은 지금의 번호로, 순서 바뀜은 남는 행끼리만 본다", () => {
    const removed = plan(data(["a", { memo: "1" }], ["gone", { memo: "2" }], ["b", { memo: "3" }]), data(["a", { memo: "1" }], ["b", { memo: "3" }]));
    expect([removed.removedRows, removed.reordered]).toEqual([[2], false]);
    const moved = plan(data(["a", { memo: "1" }], ["b", { memo: "2" }]), data(["b", { memo: "2" }], ["c", { memo: "3" }], ["a", { memo: "1" }]));
    expect([moved.removedRows, moved.reordered]).toEqual([[], true]);
  });
});
