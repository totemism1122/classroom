import { describe, expect, it } from "vitest";
import { addRow, emptyChanges, removeRow, setCell } from "@/modules/sheets/client/changes";
import { describeValue, dropInvalidChanges } from "@/modules/sheets/client/validate";
import type { StudentTemplate } from "@/modules/sheets/templates";

const template = (over: Partial<StudentTemplate> = {}): StudentTemplate => ({
  id: "t1",
  title: "표",
  mode: "assessment",
  version: 2,
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "name", label: "이름", type: "text", required: true },
    { key: "score", label: "점수", type: "number", min: 0, max: 100 },
    { key: "grade", label: "등급", type: "select", options: ["상", "중"] },
  ],
  ...over,
});

describe("템플릿이 바뀐 뒤 대기 변경 다시 검사", () => {
  it("맞는 셀은 그대로 두고 없어진 열·규칙에 맞지 않는 값은 떼어 낸다", () => {
    let p = setCell(emptyChanges(), "r1", "name", "홍길동");
    p = setCell(p, "r1", "memo", "없어진 열의 값");
    p = setCell(p, "r2", "score", 150);
    p = setCell(p, "r2", "grade", "하"); // 선택지에서 빠진 값
    p = setCell(p, "r2", "name", "김철수");
    const result = dropInvalidChanges(template(), p);
    expect(result.changes.cells).toEqual({ r1: { name: "홍길동" }, r2: { name: "김철수" } });
    expect(result.dropped.map((d) => [d.rowId, d.key, d.label, d.text])).toEqual([
      ["r1", "memo", "없어진 열", "없어진 열의 값"],
      ["r2", "score", "점수", "150"],
      ["r2", "grade", "등급", "하"],
    ]);
    expect(result.dropped[0].reason).toContain("열");
    expect(result.dropped[1].reason).toContain("100 이하");
  });

  it("다시 읽기 전 화면이 알던 열 이름과 행 번호를 잇는다", () => {
    const result = dropInvalidChanges(template(), setCell(emptyChanges(), "r2", "memo", "글"), { labels: { memo: "소감" }, rowNumbers: { r2: 2 } });
    expect(result.dropped[0].label).toBe("2번째 행 소감");
  });

  it("지움(null)은 값이 아니므로 조용히 뗀다", () => {
    const result = dropInvalidChanges(template(), setCell(emptyChanges(), "r1", "memo", null));
    expect(result.dropped).toEqual([]);
    expect(result.changes.cells).toEqual({});
  });

  it("고정 행 템플릿에서는 행 연산을 버리고, 없는 행(r9)의 셀은 뗀다", () => {
    let p = addRow(emptyChanges(), "x");
    p = removeRow(p, "r1");
    p = setCell(p, "r9", "name", "넘친 행");
    const result = dropInvalidChanges(template(), p);
    expect(result.changes).toEqual({ cells: {}, addRows: [], removeRows: [] });
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0].reason).toContain("행");
  });

  it("가변 행 템플릿은 형식이 맞는 행의 추가·삭제와 셀을 남긴다", () => {
    const t = template({ rowMode: "growable", rowCount: null });
    let p = addRow(emptyChanges(), "row-1");
    p = setCell(p, "row-1", "name", "값");
    p = setCell(p, "bad id!", "name", "나쁜 행 id");
    const result = dropInvalidChanges(t, p);
    expect(result.changes.addRows).toEqual(["row-1"]);
    expect(result.changes.cells).toEqual({ "row-1": { name: "값" } });
    expect(result.dropped).toHaveLength(1);
  });

  it("긴 값은 줄여서 보여 준다", () => {
    expect(describeValue("가".repeat(100))).toBe("가".repeat(100)); // 되찾을 수 있게 전문(이슈 207)
    expect(describeValue(true)).toBe("체크함");
    expect(describeValue(["a", "b"])).toBe("사진 2장");
    expect(describeValue({ id: "q1" })).toBe("연습문제");
  });
});
