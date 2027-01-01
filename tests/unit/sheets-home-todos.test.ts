import { describe, expect, it } from "vitest";
import type { MyEntry } from "@/modules/sheets/entries";
import { homeTodos } from "@/modules/sheets/home-todos";

// 학생 홈의 「지금 할 것」(이슈 339, ADR 0040 5절). 입력은 listMyEntries의 결과다(닫힌 수행평가는 이미 빠져 있다).

type Options = {
  mode?: "assessment" | "portfolio";
  status?: "empty" | "draft" | "submitted" | "graded";
  dueAt?: string | null;
  duePassed?: boolean;
  rowMode?: "fixed" | "growable";
  rowCount?: number;
  required?: boolean;
  rows?: { id: string; cells: Record<string, unknown> }[];
  presets?: Record<string, string>;
};

const item = (id: string, o: Options = {}): MyEntry =>
  ({
    template: {
      id,
      title: `과제 ${id}`,
      mode: o.mode ?? "assessment",
      version: 1,
      rowMode: o.rowMode ?? "fixed",
      rowCount: (o.rowMode ?? "fixed") === "fixed" ? (o.rowCount ?? 2) : null,
      columns: [
        { key: "a", label: "가", type: "text", required: o.required ?? true },
        { key: "b", label: "나", type: "text" },
        { key: "ref", label: "문항", type: "problem_ref", required: o.required ?? true, ...(o.presets ? { presets: o.presets } : {}) },
      ],
    },
    entry: { status: o.status ?? "empty", data: { rows: o.rows ?? [] } },
    dueAt: o.dueAt ?? null,
    duePassed: o.duePassed ?? false,
  }) as unknown as MyEntry;

const ids = (entries: MyEntry[]) => homeTodos(entries).map((t) => t.id);
const REF = { id: "11111111-1111-4111-8111-111111111111" };

describe("homeTodos", () => {
  it("시작 전·작성 중인 수행평가만 남긴다(제출·채점·마감 지남·포트폴리오는 빠진다)", () => {
    const all = [
      item("empty"),
      item("draft", { status: "draft" }),
      item("submitted", { status: "submitted" }),
      item("graded", { status: "graded" }),
      item("passed", { status: "draft", duePassed: true, dueAt: "2027-01-01T00:00:00.000Z" }),
      item("portfolio", { mode: "portfolio" }),
    ];
    expect(ids(all)).toEqual(["empty", "draft"]);
  });

  it("마감이 이른 순서이고, 마감 없는 과제는 뒤에 원래 순서대로 둔다", () => {
    const all = [
      item("none1"),
      item("late", { dueAt: "2027-01-10T00:00:00.000Z" }),
      item("none2"),
      item("early", { dueAt: "2027-01-02T00:00:00.000Z" }),
    ];
    expect(ids(all)).toEqual(["early", "late", "none1", "none2"]);
  });

  it("시작했는지를 함께 알린다", () => {
    expect(homeTodos([item("a"), item("b", { status: "draft" })]).map((t) => t.started)).toEqual([false, true]);
  });

  it("고정 행 표는 필수 칸을 모두 채운 행 수를 센다(교사가 문항을 지정한 칸은 채워진 것이다)", () => {
    const [todo] = homeTodos([
      item("p", {
        status: "draft",
        rowCount: 3,
        presets: { r2: REF.id },
        rows: [
          { id: "r1", cells: { a: "x", ref: REF } },
          { id: "r2", cells: { a: "y" } },
          { id: "r3", cells: { a: "z" } },
        ],
      }),
    ]);
    expect(todo.progress).toEqual({ done: 2, total: 3 });
    expect(homeTodos([item("q", { rowCount: 5 })])[0].progress).toEqual({ done: 0, total: 5 });
  });

  it("가변 행 표와 필수 칸이 없는 표는 행 수를 세지 않는다", () => {
    expect(homeTodos([item("g", { rowMode: "growable" })])[0].progress).toBeNull();
    expect(homeTodos([item("n", { required: false })])[0].progress).toBeNull();
  });
});
