import { describe, expect, it } from "vitest";
import { addRow, changesNothing, emptyChanges, removeRow, setCell, type PendingChanges, type RowData } from "@/modules/sheets/client/changes";

// 보관분을 서버 내용에 얹어도 그대로인지(이슈 224). 같다고 잘못 판단하면 글을 버리므로, 조금이라도 다르면 다르다고 해야 한다.
const server: RowData[] = [
  { id: "r1", cells: { a: "글", n: 3, photo: ["p1", "p2"], ref: { id: "q1" } } },
  { id: "r2", cells: {} },
];
const set = (rowId: string, key: string, value: unknown) => setCell(emptyChanges(), rowId, key, value);

describe("changesNothing", () => {
  it.each<[string, PendingChanges]>([
    ["같은 글", set("r1", "a", "글")],
    ["같은 숫자", set("r1", "n", 3)],
    ["같은 사진", set("r1", "photo", ["p1", "p2"])],
    ["같은 문항", set("r1", "ref", { id: "q1" })],
    ["없는 값 지우기", set("r1", "none", null)],
    ["이미 있는 행 추가", addRow(emptyChanges(), "r2")],
    ["없는 행 삭제", removeRow(emptyChanges(), "r9")],
  ])("같음: %s", (_name, pending) => {
    expect(changesNothing(server, pending)).toBe(true);
  });

  it.each<[string, PendingChanges]>([
    ["다른 글", set("r1", "a", "글 ")],
    ["빈 글", set("r1", "a", "")],
    ["없던 칸에 빈 글", set("r2", "a", "")],
    ["없던 칸에 빈 사진", set("r2", "photo", [])],
    ["글 지우기", set("r1", "a", null)],
    ["숫자와 글자", set("r1", "n", "3")],
    ["사진 순서", set("r1", "photo", ["p2", "p1"])],
    ["사진 빠짐", set("r1", "photo", ["p1"])],
    ["다른 문항", set("r1", "ref", { id: "q2" })],
    ["빈 행 추가", addRow(emptyChanges(), "r3")],
    ["빈 행 삭제", removeRow(emptyChanges(), "r2")],
    ["없는 행에 지우기만", set("r9", "a", null)],
    ["같은 글과 다른 글", setCell(set("r1", "a", "글"), "r2", "a", "더")],
  ])("다름: %s", (_name, pending) => {
    expect(changesNothing(server, pending)).toBe(false);
  });
});
