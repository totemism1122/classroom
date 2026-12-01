import { describe, expect, it } from "vitest";
import { addRow, applyChanges, countChanges, emptyChanges, isEmptyChanges, mergeChanges, removeRow, setCell, toBody, removeAttachmentIds, removeProblemRefs } from "@/modules/sheets/client/changes";

describe("자기 변경 묶음(PendingChanges)", () => {
  it("셀은 마지막에 쓴 값이 이기고 null은 지움이다", () => {
    let p = setCell(emptyChanges(), "r1", "a", "첫");
    p = setCell(p, "r1", "a", "둘");
    p = setCell(p, "r2", "b", null);
    expect(toBody(p)).toEqual({ cells: [{ rowId: "r1", key: "a", value: "둘" }, { rowId: "r2", key: "b", value: null }] });
    expect(countChanges(p)).toBe(2);
    expect(isEmptyChanges(p)).toBe(false);
    expect(isEmptyChanges(emptyChanges())).toBe(true);
  });

  it("원본을 바꾸지 않는다", () => {
    const base = setCell(emptyChanges(), "r1", "a", 1);
    setCell(base, "r1", "a", 2);
    addRow(base, "x");
    expect(base.cells.r1.a).toBe(1);
    expect(base.addRows).toEqual([]);
  });

  it("행 추가·삭제는 rows 연산이 되고, 보낸 적 없는 행의 추가와 삭제는 상쇄한다", () => {
    let p = addRow(emptyChanges(), "n1");
    p = setCell(p, "n1", "a", "값");
    expect(toBody(p)).toEqual({ cells: [{ rowId: "n1", key: "a", value: "값" }], rows: { add: [{ id: "n1" }] } });
    p = removeRow(p, "n1");
    expect(isEmptyChanges(p)).toBe(true);

    const q = removeRow(setCell(emptyChanges(), "old", "a", "x"), "old");
    expect(toBody(q)).toEqual({ cells: [], rows: { remove: ["old"] } });
  });

  it("합치면 뒤의 값이 이기고, 앞에서 추가한 행을 뒤에서 지우면 둘 다 사라진다", () => {
    const a = setCell(addRow(emptyChanges(), "n1"), "n1", "k", "앞");
    const b = setCell(emptyChanges(), "n1", "k", "뒤");
    expect(mergeChanges(a, b).cells.n1.k).toBe("뒤");
    expect(mergeChanges(a, b).addRows).toEqual(["n1"]);
    const c = removeRow(emptyChanges(), "n1");
    expect(isEmptyChanges(mergeChanges(a, c))).toBe(true);
    // 서버에 있던 행의 삭제는 남는다
    expect(mergeChanges(setCell(emptyChanges(), "s1", "k", 1), removeRow(emptyChanges(), "s1")).removeRows).toEqual(["s1"]);
  });

  it("서버가 확인한 행 위에 변경을 얹는다(없는 행은 만들고 null은 지우고 지운 행은 뺀다)", () => {
    const rows = [
      { id: "r1", cells: { a: "x", b: 1 } },
      { id: "r2", cells: { a: "y" } },
    ];
    let p = setCell(emptyChanges(), "r1", "a", null);
    p = setCell(p, "r3", "a", "새");
    p = removeRow(p, "r2");
    expect(applyChanges(rows, p)).toEqual([
      { id: "r1", cells: { b: 1 } },
      { id: "r3", cells: { a: "새" } },
    ]);
    expect(rows[0].cells).toEqual({ a: "x", b: 1 });
  });
});

describe("removeAttachmentIds", () => {
  it("image 셀 값에서 문제 id만 빼고 비면 null로 바꾼다. 다른 셀·행 변경은 건드리지 않는다", () => {
    const p = addRow(setCell(setCell(setCell(emptyChanges(), "r1", "photo", ["a", "b"]), "r2", "photo", ["a"]), "r1", "memo", "글자"), "r3");
    const { changes, affected } = removeAttachmentIds(p, ["a"]);
    expect(changes.cells).toEqual({ r1: { photo: ["b"], memo: "글자" }, r2: { photo: null } });
    expect(changes.addRows).toEqual(["r3"]);
    expect(affected).toEqual([{ rowId: "r1", key: "photo", count: 1 }, { rowId: "r2", key: "photo", count: 1 }]);
    expect(p.cells.r1.photo).toEqual(["a", "b"]); // 원본은 그대로
  });

  it("대기 변경에 없는 id면 affected가 비어 있다", () => {
    expect(removeAttachmentIds(setCell(emptyChanges(), "r1", "memo", "x"), ["zzz"]).affected).toEqual([]);
  });
});

describe("removeProblemRefs (이슈 110)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  it("거부된 문항을 가리키는 셀 변경만 떼고 다른 셀·행 변경은 그대로 둔다. 비게 된 행은 없앤다", () => {
    const p = addRow(setCell(setCell(setCell(setCell(emptyChanges(), "r1", "ref", { id: A }), "r1", "memo", "글자"), "r2", "ref", { id: A }), "r3", "ref", { id: B }), "r4");
    const { changes, affected } = removeProblemRefs(p, [A]);
    expect(changes.cells).toEqual({ r1: { memo: "글자" }, r3: { ref: { id: B } } });
    expect(changes.addRows).toEqual(["r4"]);
    expect(affected).toEqual([{ rowId: "r1", key: "ref" }, { rowId: "r2", key: "ref" }]);
    expect(p.cells.r2.ref).toEqual({ id: A }); // 원본은 그대로
  });

  it("id 대소문자는 구분하지 않고, 지움(null)·다른 값은 건드리지 않으며, 대기 변경에 없는 id면 affected가 비어 있다", () => {
    const p = setCell(setCell(emptyChanges(), "r1", "ref", null), "r1", "memo", "x");
    expect(removeProblemRefs(p, [A]).affected).toEqual([]);
    expect(removeProblemRefs(setCell(emptyChanges(), "r1", "ref", { id: A.toUpperCase() }), [A]).affected).toEqual([{ rowId: "r1", key: "ref" }]);
  });
});
