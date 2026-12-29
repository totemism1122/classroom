import { describe, expect, it } from "vitest";
import { jsonbTextBytes, mergeTemplateSchema, parseTemplateSchema } from "@/modules/sheets/schema";
import { LIMITS } from "@/modules/sheets/types";

const example = () => ({
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 5,
  columns: [
    { key: "date", label: "날짜", type: "date", width: 110 },
    { key: "problem", label: "문항", type: "problem_ref", width: 260 },
    { key: "attempt", label: "나의 풀이", type: "long_text", width: 320, required: true },
    { key: "result", label: "결과", type: "select", options: ["정답", "오답", "미완"] },
    { key: "photo", label: "풀이 사진", type: "image", maxCount: 1 },
    { key: "score", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
    { key: "feedback", label: "교사 의견", type: "long_text", teacherOnly: true },
  ],
  export: { sheetName: "수행평가", includeTeacherColumns: true },
});

function issues(input: unknown) {
  const r = parseTemplateSchema(input);
  if (r.ok) throw new Error("통과하면 안 된다");
  return r.issues;
}
function withCol(col: Record<string, unknown>, base: Record<string, unknown> = {}) {
  return { ...example(), columns: [col], ...base };
}

describe("parseTemplateSchema 정상", () => {
  it("ARCHITECTURE 예시를 통과시키고 그대로 돌려준다", () => {
    const r = parseTemplateSchema(example());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(example());
  });
  it("모든 유형을 받는다", () => {
    for (const col of [
      { key: "a", label: "A", type: "text" },
      { key: "a", label: "A", type: "long_text" },
      { key: "a", label: "A", type: "number" },
      { key: "a", label: "A", type: "date" },
      { key: "a", label: "A", type: "select", options: ["x"] },
      { key: "a", label: "A", type: "checkbox" },
      { key: "a", label: "A", type: "image" },
      { key: "a", label: "A", type: "problem_ref" },
    ]) {
      expect(parseTemplateSchema(withCol(col)).ok, col.type).toBe(true);
    }
  });
  it("label 앞뒤 공백을 다듬고 export는 생략할 수 있다", () => {
    const input = withCol({ key: "a", label: "  이름  ", type: "text" });
    delete (input as { export?: unknown }).export;
    const r = parseTemplateSchema(input);
    expect(r.ok && r.value.columns[0].label).toBe("이름");
  });
  it("portfolio는 growable이고 rowCount가 없다", () => {
    const r = parseTemplateSchema({
      version: 3, mode: "portfolio", layout: "rows", rowMode: "growable",
      columns: [{ key: "memo", label: "기록", type: "long_text" }],
    });
    expect(r.ok).toBe(true);
  });
  it("숨긴 열(hidden)을 보존한다", () => {
    const r = parseTemplateSchema({
      ...example(),
      columns: [{ key: "a", label: "A", type: "text" }, { key: "b", label: "B", type: "text", hidden: true }],
    });
    expect(r.ok && r.value.columns[1].hidden).toBe(true);
  });
  it("숨기지 않은 열이 1개 이상 필요", () => {
    const i = issues({
      ...example(),
      columns: [{ key: "a", label: "A", type: "text", hidden: true }, { key: "t", label: "T", type: "number", teacherOnly: true, hidden: true }],
    });
    expect(i[0]).toMatchObject({ path: "columns", code: "no_visible_column" });
  });
  it("관찰기록 표는 수행평가·고정 행만(growable·portfolio 거부)", () => {
    const cols = [{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }];
    const grow = { ...example(), columns: cols, rowMode: "growable" } as Record<string, unknown>;
    delete grow.rowCount;
    expect(issues(grow)[0]).toMatchObject({ code: "observation_sheet_constraints" });
    expect(issues(grow)[0].message).toContain("관찰기록 표");
    expect(issues({ ...grow, mode: "portfolio" }).some((x) => x.code === "observation_sheet_constraints")).toBe(true);
    // 학생 열이 있으면 제약 없음
    expect(parseTemplateSchema({ ...grow, columns: [...cols, { key: "a", label: "A", type: "text" }] }).ok).toBe(true);
  });
  it("교사 전용 열만 있는 관찰기록 표를 허용한다(결정 H)", () => {
    const r = parseTemplateSchema({
      ...example(),
      columns: [{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }],
    });
    expect(r.ok).toBe(true);
  });
});

describe("parseTemplateSchema 최상위 오류", () => {
  it.each([
    [null], ["x"], [[]], [42],
  ])("객체가 아니면 거부 %j", (input) => {
    expect(issues(input)[0].code).toBe("not_object");
  });
  it("version은 양의 정수", () => {
    for (const v of [0, -1, 1.5, "1", undefined, 2147483648]) {
      const i = issues({ ...example(), version: v });
      expect(i.some((x) => x.path === "version"), String(v)).toBe(true);
    }
  });
  it("mode·layout·rowMode 값 검사", () => {
    expect(issues({ ...example(), mode: "quiz" }).some((x) => x.path === "mode")).toBe(true);
    expect(issues({ ...example(), layout: "cards" }).some((x) => x.path === "layout")).toBe(true);
    expect(issues({ ...example(), rowMode: "free" }).some((x) => x.path === "rowMode")).toBe(true);
  });
  it("fixed는 rowCount 필수, 1~상한", () => {
    const base = example() as Record<string, unknown>;
    delete base.rowCount;
    expect(issues(base).some((x) => x.path === "rowCount")).toBe(true);
    expect(issues({ ...base, rowCount: 0 }).some((x) => x.path === "rowCount")).toBe(true);
    expect(issues({ ...base, rowCount: 2.5 }).some((x) => x.path === "rowCount")).toBe(true);
    expect(issues({ ...base, rowCount: LIMITS.rowCount + 1 }).some((x) => x.path === "rowCount")).toBe(true);
    expect(parseTemplateSchema({ ...base, rowCount: LIMITS.rowCount }).ok).toBe(true);
    expect(parseTemplateSchema({ ...base, rowCount: 1 }).ok).toBe(true);
  });
  it("growable에 rowCount를 쓰면 거부", () => {
    const i = issues({ ...example(), rowMode: "growable" });
    expect(i.find((x) => x.path === "rowCount")?.message).toContain("가변");
  });
  it("portfolio는 growable만", () => {
    const i = issues({ ...example(), mode: "portfolio", columns: [{ key: "a", label: "A", type: "text" }] });
    expect(i.find((x) => x.path === "rowMode")?.message).toContain("포트폴리오");
  });
  it("portfolio에는 required가 없다(제출이 없다)", () => {
    const i = issues({
      version: 1, mode: "portfolio", layout: "rows", rowMode: "growable",
      columns: [{ key: "a", label: "기록", type: "text", required: true }],
    });
    expect(i[0].path).toBe("columns[0].required");
    expect(i[0].message).toContain("기록");
    expect(i[0].message).toContain("포트폴리오");
  });
  it("모르는 최상위 키 거부(엄격)", () => {
    const i = issues({ ...example(), theme: "dark" });
    expect(i[0]).toMatchObject({ path: "theme", code: "unknown_key" });
  });
});

describe("parseTemplateSchema 열 공통", () => {
  it("columns는 1개 이상 상한 이하", () => {
    expect(issues({ ...example(), columns: [] }).some((x) => x.path === "columns")).toBe(true);
    expect(issues({ ...example(), columns: "x" }).some((x) => x.path === "columns")).toBe(true);
    const many = Array.from({ length: LIMITS.columns + 1 }, (_, n) => ({ key: `c${n}`, label: `열${n}`, type: "text" }));
    expect(issues({ ...example(), columns: many }).some((x) => x.path === "columns")).toBe(true);
    expect(parseTemplateSchema({ ...example(), columns: many.slice(0, LIMITS.columns) }).ok).toBe(true);
  });
  it("key 형식: 영문 시작·영숫자 밑줄·40자", () => {
    for (const key of ["", "1a", "_a", "a-b", "한글", "a b", "a".repeat(41), 3]) {
      const i = issues(withCol({ key, label: "A", type: "text" }));
      expect(i.some((x) => x.path === "columns[0].key"), String(key)).toBe(true);
    }
    expect(parseTemplateSchema(withCol({ key: "a".repeat(40), label: "A", type: "text" })).ok).toBe(true);
    expect(parseTemplateSchema(withCol({ key: "A_1", label: "A", type: "text" })).ok).toBe(true);
  });
  it("key 중복은 어느 열인지 알려 준다", () => {
    const i = issues({
      ...example(),
      columns: [
        { key: "a", label: "첫째", type: "text" },
        { key: "a", label: "둘째", type: "number" },
      ],
    });
    expect(i[0]).toMatchObject({ path: "columns[1].key", code: "duplicate_key" });
    expect(i[0].message).toContain("둘째");
    expect(i[0].message).toContain("첫째");
  });
  it("label은 필수·공백 아님·길이 상한", () => {
    for (const label of ["", "   ", undefined, 3, "가".repeat(LIMITS.labelLength + 1)]) {
      expect(issues(withCol({ key: "a", label, type: "text" })).some((x) => x.path === "columns[0].label")).toBe(true);
    }
    expect(parseTemplateSchema(withCol({ key: "a", label: "가".repeat(LIMITS.labelLength), type: "text" })).ok).toBe(true);
  });
  it("모르는 type 거부, formula는 2학기 안내", () => {
    expect(issues(withCol({ key: "a", label: "A", type: "video" }))[0].code).toBe("invalid_type");
    // 유형이 틀리면 유형별 항목 소음은 내지 않는다.
    expect(issues(withCol({ key: "a", label: "A", type: "video", options: ["x"] }))).toHaveLength(1);
    expect(parseTemplateSchema({ ...example(), version: 2147483647 }).ok).toBe(true);
    const f = issues(withCol({ key: "total", label: "합계", type: "formula" }))[0];
    expect(f.code).toBe("formula_unsupported");
    expect(f.message).toContain("2학기");
    expect(f.message).toContain("합계");
    expect(f.message).toContain("total");
  });
  it("모르는 열 키 거부, 유형에 맞지 않는 옵션 거부", () => {
    expect(issues(withCol({ key: "a", label: "A", type: "text", color: "red" }))[0].code).toBe("unknown_key");
    expect(issues(withCol({ key: "a", label: "A", type: "text", options: ["x"] }))[0].code).toBe("unknown_key");
    expect(issues(withCol({ key: "a", label: "A", type: "text", min: 0 }))[0].code).toBe("unknown_key");
    expect(issues(withCol({ key: "a", label: "A", type: "number", maxCount: 2 }))[0].code).toBe("unknown_key");
  });
  it("width는 정수이고 범위 안", () => {
    for (const width of [0, 59, 601, 100.5, "100"]) {
      expect(issues(withCol({ key: "a", label: "A", type: "text", width })).some((x) => x.path === "columns[0].width")).toBe(true);
    }
    for (const width of [60, 600]) {
      expect(parseTemplateSchema(withCol({ key: "a", label: "A", type: "text", width })).ok).toBe(true);
    }
  });
  it("required·teacherOnly·hidden은 boolean", () => {
    for (const f of ["required", "teacherOnly", "hidden"]) {
      expect(issues(withCol({ key: "a", label: "A", type: "text", [f]: "yes" })).some((x) => x.path === `columns[0].${f}`)).toBe(true);
    }
  });
  it("모순 조합: teacherOnly+required, teacherOnly+image/problem_ref", () => {
    const a = issues(withCol({ key: "a", label: "점수", type: "number", teacherOnly: true, required: true }));
    expect(a[0].path).toBe("columns[0].required");
    expect(a[0].message).toContain("교사 전용");
    for (const type of ["image", "problem_ref"]) {
      const b = issues(withCol({ key: "a", label: "X", type, teacherOnly: true }));
      expect(b[0].path, type).toBe("columns[0].teacherOnly");
    }
  });
  it("열 하나에 오류가 여럿이면 모두 모은다", () => {
    const i = issues(withCol({ key: "1x", label: "", type: "text", width: 5 }));
    expect(i.map((x) => x.path).sort()).toEqual(["columns[0].key", "columns[0].label", "columns[0].width"]);
  });
  it("열이 객체가 아니면 거부", () => {
    expect(issues({ ...example(), columns: ["a"] })[0].path).toBe("columns[0]");
  });
});

describe("parseTemplateSchema 유형별 옵션", () => {
  const sel = (options: unknown) => withCol({ key: "r", label: "결과", type: "select", options });
  it("select.options는 비어 있지 않은 문자열 배열", () => {
    for (const o of [undefined, [], "x", [1], [""], ["  "]]) {
      expect(issues(sel(o)).some((x) => x.path.startsWith("columns[0].options")), JSON.stringify(o)).toBe(true);
    }
  });
  it("options 중복·길이·개수", () => {
    expect(issues(sel(["a", "b", "a"]))[0].code).toBe("duplicate_option");
    expect(issues(sel(["a", " a "]))[0].code).toBe("duplicate_option");
    expect(issues(sel(["가".repeat(LIMITS.optionLength + 1)])).length).toBe(1);
    const many = Array.from({ length: LIMITS.optionCount + 1 }, (_, n) => `o${n}`);
    expect(issues(sel(many))[0].path).toBe("columns[0].options");
    expect(parseTemplateSchema(sel(many.slice(0, LIMITS.optionCount))).ok).toBe(true);
  });
  it("options는 다듬어서 저장", () => {
    const r = parseTemplateSchema(sel([" 정답 ", "오답"]));
    expect(r.ok && (r.value.columns[0] as { options: string[] }).options).toEqual(["정답", "오답"]);
  });
  const num = (extra: Record<string, unknown>) => withCol({ key: "n", label: "점수", type: "number", ...extra });
  it("number min/max는 |x| ≤ 1e15", () => {
    expect(parseTemplateSchema(num({ min: -1e15, max: 1e15 })).ok).toBe(true);
    expect(issues(num({ max: 1.1e15 }))[0].path).toBe("columns[0].max");
    expect(issues(num({ min: -1e300 }))[0].path).toBe("columns[0].min");
  });
  it("number min/max는 유한수이고 min ≤ max", () => {
    expect(parseTemplateSchema(num({ min: 0, max: 0 })).ok).toBe(true);
    expect(parseTemplateSchema(num({ min: -5 })).ok).toBe(true);
    expect(parseTemplateSchema(num({ max: 5.5 })).ok).toBe(true);
    expect(issues(num({ min: 5, max: 4 }))[0].path).toBe("columns[0].min");
    expect(issues(num({ min: "0" }))[0].path).toBe("columns[0].min");
    expect(issues(num({ max: Infinity }))[0].path).toBe("columns[0].max");
    expect(issues(num({ max: null }))[0].path).toBe("columns[0].max");
  });
  const img = (maxCount: unknown) => withCol({ key: "p", label: "사진", type: "image", maxCount });
  it("image.maxCount는 1 이상 상한 이하 정수", () => {
    for (const m of [0, 1.5, "2", LIMITS.imageMaxCount.max + 1]) {
      expect(issues(img(m))[0].path, String(m)).toBe("columns[0].maxCount");
    }
    expect(parseTemplateSchema(img(1)).ok).toBe(true);
    expect(parseTemplateSchema(img(LIMITS.imageMaxCount.max)).ok).toBe(true);
  });
});

describe("parseTemplateSchema export", () => {
  const ex = (e: unknown) => ({ ...example(), export: e });
  it("sheetName: 1~31자, 금지 문자·앞뒤 작은따옴표·History 불가", () => {
    for (const name of ["", "가".repeat(32), "a:b", "a\\b", "a/b", "a?b", "a*b", "a[b", "a]b", "'a", "a'", "History", "history"]) {
      expect(issues(ex({ sheetName: name })).some((x) => x.path === "export.sheetName"), name).toBe(true);
    }
    expect(parseTemplateSchema(ex({ sheetName: "가".repeat(31) })).ok).toBe(true);
    expect(parseTemplateSchema(ex({ sheetName: "a'b" })).ok).toBe(true);
  });
  it("includeTeacherColumns는 boolean, 모르는 키 거부, 객체여야 함", () => {
    expect(issues(ex({ includeTeacherColumns: 1 }))[0].path).toBe("export.includeTeacherColumns");
    expect(issues(ex({ format: "csv" }))[0].code).toBe("unknown_key");
    expect(issues(ex("x"))[0].path).toBe("export");
    expect(parseTemplateSchema(ex({})).ok).toBe(true);
  });
});

describe("parseTemplateSchema 문자열 안전", () => {
  it("NUL·외톨이 서로게이트는 label·options·sheetName에서 거부", () => {
    for (const bad of ["a\u0000b", "a\ud800b", "a\udc00b"]) {
      expect(issues(withCol({ key: "a", label: bad, type: "text" }))[0].code).toBe("unsafe_text");
      expect(issues(withCol({ key: "a", label: "A", type: "select", options: [bad] }))[0].code).toBe("unsafe_text");
      expect(issues({ ...example(), export: { sheetName: bad } })[0].code).toBe("unsafe_text");
    }
    expect(issues(withCol({ key: "a", label: "x\u0000", type: "text" }))[0].message).toContain("쓸 수 없는 문자");
    expect(parseTemplateSchema(withCol({ key: "a", label: "풀이 😀", type: "text" })).ok).toBe(true);
  });
});

describe("parseTemplateSchema 크기", () => {
  it("jsonbTextBytes는 숫자를 지수 없이 풀어서 센다", () => {
    expect(jsonbTextBytes({ n: 1e21 })).toBe(29);
    expect(jsonbTextBytes({ n: 1e-7 })).toBe(16);
    expect(jsonbTextBytes({ n: -5e-324 })).toBe(334);
    expect(jsonbTextBytes({ n: 1.5e22 })).toBe(Buffer.byteLength(`{"n": 15${"0".repeat(21)}}`));
  });
  it("jsonbTextBytes는 jsonb::text처럼 구분자 뒤 공백을 센다", () => {
    expect(jsonbTextBytes({ a: 1, b: [1, 2] })).toBe(Buffer.byteLength('{"a": 1, "b": [1, 2]}'));
    expect(jsonbTextBytes("가")).toBe(Buffer.byteLength('"가"'));
  });
  it("256KiB를 넘으면 거부", () => {
    // 한글 60자 옵션 30개 × 열 60개 ≈ 324KB: 열·옵션 상한 안인데도 바이트 상한에 걸린다.
    const col = (n: number) => ({
      key: `c${n}`, label: "가".repeat(LIMITS.labelLength), type: "select",
      options: Array.from({ length: LIMITS.optionCount }, (_, k) => "가".repeat(LIMITS.optionLength - 2) + String(k).padStart(2, "0")),
    });
    const r = parseTemplateSchema({ ...example(), columns: Array.from({ length: LIMITS.columns }, (_, n) => col(n)) });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues[0]).toMatchObject({ path: "", code: "schema_too_large" });
      expect(r.issues[0].message).toContain("256KB");
    }
    // 같은 모양에서 열 하나는 통과한다.
    expect(parseTemplateSchema({ ...example(), columns: [col(0)] }).ok).toBe(true);
  });
});

describe("submitMessage(ADR 0036)", () => {
  const parse = (submitMessage: unknown, over: object = {}) => parseTemplateSchema({ ...example(), ...over, submitMessage });
  const value = (r: ReturnType<typeof parse>) => (r.ok ? r.value.submitMessage : r.issues);

  it("앞뒤 공백을 떼고 줄바꿈을 맞춘다. 비면 항목이 없다. 없는 옛 문서는 그대로다", () => {
    expect(value(parse("  이름을 확인하세요.\r\n둘째 줄  "))).toBe("이름을 확인하세요.\n둘째 줄");
    for (const empty of ["", "  \n "]) {
      const r = parse(empty);
      expect(r.ok && "submitMessage" in r.value).toBe(false);
    }
    const old = parseTemplateSchema(example());
    expect(old.ok && "submitMessage" in old.value).toBe(false);
  });

  it("이어진 빈 줄은 하나로 줄이고 5줄까지만 받는다. CR·CRLF도 줄바꿈이다", () => {
    expect(value(parse("하나\r\n\r\n \r\n\r둘\r셋"))).toBe("하나\n\n둘\n셋");
    expect(value(parse("1\n2\n3\n4\n5"))).toBe("1\n2\n3\n4\n5");
    const six = parse("1\r\n2\r\n3\r\n4\r\n5\r\n6");
    expect(six.ok ? [] : six.issues.map((i) => i.path)).toEqual(["submitMessage"]);
  });

  it("보이는 글자가 없으면 빈 것이다(너비 0 글자)", () => {
    for (const empty of ["\u200B", "\u200B\n\u2060\uFEFF \u00AD"]) {
      const r = parse(empty);
      expect(r.ok && "submitMessage" in r.value).toBe(false);
    }
    expect(value(parse("가\n\u200B\n\n나"))).toBe("가\n\n나");
  });

  it("200자까지, 글자가 아니거나 안전하지 않은 문자는 오류, 포트폴리오에는 둘 수 없다", () => {
    expect(value(parse("가".repeat(200)))).toHaveLength(200);
    for (const bad of ["가".repeat(201), 5, "a\u0000"]) expect(parse(bad).ok, String(bad).slice(0, 10)).toBe(false);
    const portfolio = parse("확인", { mode: "portfolio", rowMode: "growable", rowCount: undefined, columns: [{ key: "a", label: "글", type: "text" }] });
    expect(portfolio.ok ? [] : portfolio.issues.map((i) => i.code)).toEqual(["submit_message_not_allowed"]);
  });

  it("병합은 새 문구를 따르고(지우면 없어지고) version이 오른다", () => {
    const before = parseTemplateSchema({ ...example(), submitMessage: "옛 문구" });
    const after = parseTemplateSchema(example());
    if (!before.ok || !after.ok) throw new Error("fixture");
    const merged = mergeTemplateSchema(before.value, after.value);
    expect(merged.ok && "submitMessage" in merged.value.schema).toBe(false);
    expect(merged.ok && merged.value.schema.version).toBe(before.value.version + 1);
  });
});
