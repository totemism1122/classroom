import { describe, expect, it } from "vitest";
import {
  findMissingRequired,
  fixedRowIds,
  isObservationSheet,
  isValidRowId,
  resolveWritableColumn,
  studentColumns,
  teacherColumns,
  validateCellValue,
} from "@/modules/sheets/cells";
import type { SheetColumn, TemplateSchema } from "@/modules/sheets/types";
import { LIMITS } from "@/modules/sheets/types";

const col = (c: Record<string, unknown>) => ({ key: "k", label: "열", ...c }) as SheetColumn;
const UUID = "123e4567-e89b-42d3-a456-426614174000";
const ok = (c: SheetColumn, v: unknown) => {
  const r = validateCellValue(c, v);
  if (!r.ok) throw new Error(r.message);
  return r.value;
};
const msg = (c: SheetColumn, v: unknown) => {
  const r = validateCellValue(c, v);
  if (r.ok) throw new Error("통과하면 안 된다");
  return r.message;
};

describe("validateCellValue", () => {
  it("모든 유형에서 null은 빈 값", () => {
    for (const type of ["text", "long_text", "number", "date", "checkbox", "image", "problem_ref"]) {
      expect(ok(col({ type }), null)).toBeNull();
    }
    expect(ok(col({ type: "select", options: ["a"] }), null)).toBeNull();
  });
  it("text: 문자열, 상한", () => {
    expect(ok(col({ type: "text" }), "안녕")).toBe("안녕");
    expect(ok(col({ type: "text" }), "가".repeat(LIMITS.textLength))).toHaveLength(LIMITS.textLength);
    expect(msg(col({ type: "text", label: "이름" }), "가".repeat(LIMITS.textLength + 1))).toContain("이름");
    expect(msg(col({ type: "text" }), 3)).toContain("글");
  });
  it("long_text: 상한이 더 크다", () => {
    expect(ok(col({ type: "long_text" }), "가".repeat(LIMITS.longTextLength))).toHaveLength(LIMITS.longTextLength);
    expect(() => ok(col({ type: "long_text" }), "가".repeat(LIMITS.longTextLength + 1))).toThrow();
    expect(() => ok(col({ type: "long_text" }), { a: 1 })).toThrow();
  });
  it("문자열 값에 NUL·외톨이 서로게이트는 거부", () => {
    for (const t of ["text", "long_text"]) {
      expect(msg(col({ type: t, label: "메모" }), "a\u0000b")).toContain("쓸 수 없는 문자");
      expect(() => ok(col({ type: t }), "a\ud800")).toThrow();
      expect(ok(col({ type: t }), "😀")).toBe("😀");
    }
  });
  it("number: |x| ≤ 1e15", () => {
    expect(ok(col({ type: "number" }), 1e15)).toBe(1e15);
    expect(() => ok(col({ type: "number" }), 1e16)).toThrow();
    expect(() => ok(col({ type: "number" }), -1e300)).toThrow();
  });
  it("number: 유한수, min/max 경계 포함", () => {
    const c = col({ type: "number", min: 0, max: 10 });
    expect(ok(c, 0)).toBe(0);
    expect(ok(c, 10)).toBe(10);
    expect(ok(c, 2.5)).toBe(2.5);
    expect(msg(c, -0.1)).toContain("0");
    expect(msg(c, 10.1)).toContain("10");
    for (const v of [NaN, Infinity, "5", true]) expect(() => ok(c, v)).toThrow();
    expect(ok(col({ type: "number" }), -1e9)).toBe(-1e9);
  });
  it("date: YYYY-MM-DD 실제 날짜", () => {
    const c = col({ type: "date" });
    expect(ok(c, "2027-03-02")).toBe("2027-03-02");
    expect(ok(c, "2028-02-29")).toBe("2028-02-29");
    expect(ok(c, "1900-01-01")).toBe("1900-01-01");
    expect(ok(c, "2100-12-31")).toBe("2100-12-31");
    expect(() => ok(c, "1899-12-31")).toThrow();
    expect(() => ok(c, "2101-01-01")).toThrow();
    expect(() => ok(c, "0000-01-01")).toThrow();
    for (const v of ["2027-02-29", "2027-13-01", "2027-3-2", "2027/03/02", "2027-03-02T00:00", "", 20270302]) {
      expect(() => ok(c, v), String(v)).toThrow();
    }
  });
  it("select: options 중 하나", () => {
    const c = col({ type: "select", options: ["정답", "오답"] });
    expect(ok(c, "정답")).toBe("정답");
    expect(msg(c, "미완")).toContain("선택지");
    expect(() => ok(c, 1)).toThrow();
  });
  it("checkbox: boolean", () => {
    const c = col({ type: "checkbox" });
    expect(ok(c, true)).toBe(true);
    expect(ok(c, false)).toBe(false);
    expect(() => ok(c, "true")).toThrow();
    expect(() => ok(c, 1)).toThrow();
  });
  it("image: 첨부 id 배열, 길이 ≤ maxCount(기본 1), 중복 불가", () => {
    const one = col({ type: "image" });
    expect(ok(one, [UUID])).toEqual([UUID]);
    expect(ok(one, [])).toEqual([]);
    expect(() => ok(one, [UUID, "223e4567-e89b-42d3-a456-426614174000"])).toThrow();
    const two = col({ type: "image", maxCount: 2 });
    expect(ok(two, [UUID, "223e4567-e89b-42d3-a456-426614174000"])).toHaveLength(2);
    expect(() => ok(two, [UUID, UUID])).toThrow();
    // 대문자는 소문자로 정규화하고 중복도 정규화 뒤에 본다.
    expect(ok(two, [UUID.toUpperCase()])).toEqual([UUID]);
    expect(() => ok(two, [UUID, UUID.toUpperCase()])).toThrow();
    // maxCount를 줄인 뒤 줄이는 방향의 쓰기(3장→2장)는 새 상한 안이라 통과한다.
    expect(ok(col({ type: "image", maxCount: 2 }), [UUID, "223e4567-e89b-42d3-a456-426614174000"])).toHaveLength(2);
    expect(() => ok(two, ["nope"])).toThrow();
    expect(() => ok(two, UUID)).toThrow();
  });
  it("problem_ref: { id: uuid }만 남기고 학생 입력의 summary는 버린다(서버가 채움)", () => {
    const c = col({ type: "problem_ref" });
    expect(ok(c, { id: UUID })).toEqual({ id: UUID });
    expect(ok(c, { id: UUID.toUpperCase() })).toEqual({ id: UUID });
    expect(ok(c, { id: UUID, summary: "조작된 요약" })).toEqual({ id: UUID });
    expect(() => ok(c, UUID)).toThrow();
    expect(() => ok(c, { id: "x" })).toThrow();
    expect(() => ok(c, { id: UUID, extra: 1 })).toThrow();
  });
  it("값 검증은 hidden 열도 같은 규칙(쓰기 허용 여부는 resolveWritableColumn)", () => {
    expect(ok(col({ type: "text", hidden: true }), "a")).toBe("a");
  });
});

const schema = (columns: Record<string, unknown>[], extra: Partial<TemplateSchema> = {}): TemplateSchema => ({
  version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 3,
  columns: columns as unknown as SheetColumn[], ...extra,
});

describe("행 id", () => {
  it("fixed: r1…rN", () => {
    expect(fixedRowIds(schema([{ key: "a", label: "A", type: "text" }], { rowCount: 3 }))).toEqual(["r1", "r2", "r3"]);
    expect(isValidRowId(schema([], { rowCount: 3 }), "r3")).toBe(true);
    expect(isValidRowId(schema([], { rowCount: 3 }), "r4")).toBe(false);
    expect(isValidRowId(schema([], { rowCount: 3 }), "r0")).toBe(false);
    expect(isValidRowId(schema([], { rowCount: 3 }), "r01")).toBe(false);
  });
  it("growable: 형식만(클라이언트 uuid), fixedRowIds는 null", () => {
    const g = schema([], { rowMode: "growable", rowCount: undefined });
    expect(fixedRowIds(g)).toBeNull();
    expect(isValidRowId(g, UUID)).toBe(true);
    expect(isValidRowId(g, "a_b-C9")).toBe(true);
    expect(isValidRowId(g, "")).toBe(false);
    expect(isValidRowId(g, "a".repeat(41))).toBe(false);
    expect(isValidRowId(g, "a b")).toBe(false);
    for (const bad of ["__proto__", "constructor", "prototype"]) expect(isValidRowId(g, bad), bad).toBe(false);
  });
});

describe("열 접근", () => {
  const s = schema([
    { key: "a", label: "A", type: "text" },
    { key: "h", label: "H", type: "text", hidden: true },
    { key: "t", label: "T", type: "number", teacherOnly: true },
  ]);
  it("studentColumns·teacherColumns는 hidden을 뺀다", () => {
    expect(studentColumns(s).map((c) => c.key)).toEqual(["a"]);
    expect(teacherColumns(s).map((c) => c.key)).toEqual(["t"]);
  });
  it("resolveWritableColumn: 학생은 학생 열만, 교사는 teacherOnly 열만", () => {
    expect(resolveWritableColumn(s, "a", "student")).toMatchObject({ ok: true, column: { key: "a" } });
    expect(resolveWritableColumn(s, "t", "teacher")).toMatchObject({ ok: true });
    expect(resolveWritableColumn(s, "t", "student")).toMatchObject({ ok: false, code: "teacher_only_column", status: 403 });
    expect(resolveWritableColumn(s, "a", "teacher")).toMatchObject({ ok: false, code: "student_column", status: 403 });
    expect(resolveWritableColumn(s, "h", "student")).toMatchObject({ ok: false, code: "hidden_column", status: 400 });
    expect(resolveWritableColumn(s, "zz", "student")).toMatchObject({ ok: false, code: "unknown_column", status: 400 });
  });
});

describe("findMissingRequired", () => {
  const cols = [
    { key: "a", label: "풀이", type: "long_text", required: true },
    { key: "n", label: "횟수", type: "number", required: true },
    { key: "c", label: "확인", type: "checkbox", required: true },
    { key: "p", label: "사진", type: "image", required: true },
    { key: "o", label: "선택", type: "text" },
    { key: "t", label: "점수", type: "number", teacherOnly: true },
    { key: "h", label: "숨김", type: "text", required: true, hidden: true },
  ];
  const full = { a: "내용", n: 0, c: true, p: [UUID] };
  it("fixed: 모든 행 × 필수 열. 값이 쓰이지 않은 행도 빠짐으로 센다", () => {
    const s = schema(cols, { rowCount: 2 });
    const m = findMissingRequired(s, { rows: [{ id: "r1", cells: full }] });
    expect(m.map((x) => `${x.rowId}.${x.key}`)).toEqual(["r2.a", "r2.n", "r2.c", "r2.p"]);
    expect(m[0].message).toContain("2");
    expect(m[0].message).toContain("풀이");
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: full }, { id: "r2", cells: full }] })).toEqual([]);
  });
  it("빈 값: null·undefined·공백 문자열·빈 배열. 0은 값이다", () => {
    const s = schema(cols, { rowCount: 1 });
    const m = findMissingRequired(s, { rows: [{ id: "r1", cells: { a: "  ", n: null, c: true, p: [] } }] });
    expect(m.map((x) => x.key)).toEqual(["a", "n", "p"]);
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: { ...full, n: 0 } }] })).toEqual([]);
  });
  it("필수 checkbox는 true여야 한다", () => {
    const s = schema([{ key: "c", label: "확인", type: "checkbox", required: true }], { rowCount: 1 });
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: { c: false } }] })).toHaveLength(1);
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: { c: true } }] })).toHaveLength(0);
  });
  it("hidden·teacherOnly 열은 검사하지 않는다", () => {
    const s = schema(cols, { rowCount: 1 });
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: full }] })).toEqual([]);
  });
  it("growable: 있는 행의 필수 열을 본다", () => {
    const s = schema(cols, { rowMode: "growable", rowCount: undefined });
    const m = findMissingRequired(s, { rows: [{ id: UUID, cells: { a: "x" } }] });
    expect(m.map((x) => x.key)).toEqual(["n", "c", "p"]);
    expect(m[0].rowId).toBe(UUID);
    expect(m[0].message).toContain("1번째 행");
  });
  it("growable: 행이 0개인데 필수 열이 있으면 행 없음으로 보고(결정 G)", () => {
    const s = schema(cols, { rowMode: "growable", rowCount: undefined });
    for (const d of [{}, { rows: [] }]) {
      const m = findMissingRequired(s, d);
      expect(m).toHaveLength(1);
      expect(m[0]).toMatchObject({ rowId: null, key: null });
      expect(m[0].message).toContain("행");
    }
  });
  it("portfolio는 검사하지 않는다", () => {
    const s = schema(cols, { mode: "portfolio", rowMode: "growable", rowCount: undefined });
    expect(findMissingRequired(s, {})).toEqual([]);
  });
  it("프로토타입 키를 값으로 읽지 않는다", () => {
    const s = schema([{ key: "toString", label: "T", type: "text", required: true }], { rowCount: 1 });
    expect(findMissingRequired(s, { rows: [{ id: "r1", cells: {} }] })).toHaveLength(1);
    const g = schema([{ key: "a", label: "A", type: "text", required: true }], { rowMode: "growable", rowCount: undefined });
    // __proto__ 행은 Map으로 다뤄 다른 행에 영향이 없다.
    const rows = JSON.parse('{"rows":[{"id":"__proto__","cells":{"a":"x"}},{"id":"k1","cells":{}}]}');
    expect(findMissingRequired(g, rows).map((x) => x.rowId)).toEqual(["k1"]);
  });
  it("관찰기록 표(teacherOnly 열만): 학생은 쓸 열이 없고 필수 검사는 비어 있다(결정 H)", () => {
    const s = schema([{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }], { rowCount: 2 });
    expect(resolveWritableColumn(s, "obs", "student")).toMatchObject({ ok: false, status: 403 });
    expect(resolveWritableColumn(s, "obs", "teacher")).toMatchObject({ ok: true });
    expect(studentColumns(s)).toEqual([]);
    expect(isObservationSheet(s)).toBe(true);
    expect(isObservationSheet(schema([{ key: "a", label: "A", type: "text" }, { key: "t", label: "T", type: "text", teacherOnly: true }]))).toBe(false);
    // 학생 열이 숨겨졌으면 관찰기록 표다.
    expect(isObservationSheet(schema([{ key: "a", label: "A", type: "text", hidden: true }, { key: "t", label: "T", type: "text", teacherOnly: true }]))).toBe(true);
    expect(findMissingRequired(s, {})).toEqual([]);
  });
  it("필수 열이 없으면 항상 빈 배열", () => {
    expect(findMissingRequired(schema([{ key: "a", label: "A", type: "text" }]), {})).toEqual([]);
  });
});
