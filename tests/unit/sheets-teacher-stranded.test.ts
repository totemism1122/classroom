import { describe, expect, it } from "vitest";
import { strandedEdits } from "@/modules/sheets/teacher-stranded";
import type { TemplateSchema } from "@/modules/sheets/types";

// 이슈 366: 학생이 지운 행에 쓴 교사 편집은 서버에 갈 곳이 없다. 그런 편집만 골라낸다.
const growable = { version: 1, mode: "assessment", layout: "rows", rowMode: "growable", columns: [] } as unknown as TemplateSchema;
const fixed = { ...growable, rowMode: "fixed", rowCount: 2 } as TemplateSchema;
const entry = { data: { rows: [{ id: "a", cells: {} }] }, removedRows: ["b"] };
const edit = (rowId: string) => ({ rowId, key: "opinion", value: "의견" });

describe("strandedEdits", () => {
  it("가변 행 표에서는 지금 행도 삭제된 행(removedRows)도 아닌 행의 편집만 고른다", () => {
    expect(strandedEdits(growable, entry, [edit("a"), edit("b"), edit("c")])).toEqual([edit("c")]);
  });
  it("고정 행 표에는 생기지 않는다(저장한 적 없는 행도 쓸 수 있다)", () => {
    expect(strandedEdits(fixed, { data: { rows: [] }, removedRows: [] }, [edit("r1"), edit("r2")])).toEqual([]);
  });
});
