import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { IDENTIFYING_META_KEYS } from "@/modules/courses/erasure";

// 감사 meta의 키는 학생 식별값인지 아닌지 먼저 정한다(ADR 0028 5절). 새 키가 생기면 여기서 실패한다:
// 식별값이면 erasure.ts의 IDENTIFYING_META_KEYS에, 아니면 아래 KEPT에 넣는다.
// student.erase(표별 건수)·audit.prune(대상별 건수)·가져오기 건수처럼 리터럴이 아닌 것은 DYNAMIC에 적는다.
// 값으로 중첩한 객체 리터럴의 키는 `status.studentName`처럼 잡는다. 삭제 SQL(meta - 키)은 최상위 키만 지우므로 중첩 키에는 식별값을 넣지 않는다.
// 한계(이 시험이 못 잡는다): meta 객체를 만든 뒤에 속성을 더하는 것, action이 펼침(...) 안에 있어 사건 리터럴로 보이지 않는 것.
const KEPT = [
  "added", "classNo", "courseId", "created", "date", "enabled", "endsOn", "ended", "extraPromptLength", "fields", "files", "fromCourseId",
  "grade", "hidden", "kind", "layout", "minutes", "missing", "mode", "month", "pinned", "problems", "public", "published",
  "readOnly", "recipients", "rememberEnabled", "renamed", "requested", "scope", "sourceId", "startsOn", "status", "tab",
  "teacherColumns", "templateId", "toCourseId", "unchanged", "unitId", "version", "count", "year", "dueAt", "until", "budgetFrom", "budgetTo", "limitFrom", "limitTo",
];
const DYNAMIC = [
  "src/modules/audit/read.ts: r.meta", // 읽기
  "src/modules/courses/erasure.ts: done",
  "src/modules/problems/import.ts: ...counts", // 난이도별 건수
  "src/modules/audit/index.ts: event.meta", // record()가 받은 것을 그대로 넘긴다
  "worker/src/retention.ts: counts",
];

const ROOT = join(import.meta.dirname, "..", "..");
const sources = ["src", "worker/src", "scripts"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("src/generated/") && !file.startsWith("scripts/seed")),
);

function collect(path: string, keys: Set<string>, dynamic: Set<string>, text = readFileSync(join(ROOT, path), "utf8")): void {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    nodes.push(node);
    ts.forEachChild(node, walk);
  };
  walk(source);
  // 이름이 가리키는 선언: 쓰는 곳을 감싸는 가장 안쪽 범위의 것(const meta = {...} 또는 매개변수 meta: {...}).
  const scopeOf = (node: ts.Node): ts.Node => {
    let up = node.parent;
    while (!ts.isBlock(up) && !ts.isSourceFile(up) && !ts.isFunctionLike(up)) up = up.parent;
    return up;
  };
  const resolve = (use: ts.Identifier) =>
    nodes
      .filter((n): n is ts.VariableDeclaration | ts.ParameterDeclaration => (ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.name.getText() === use.text)
      .filter((n) => scopeOf(n).pos <= use.pos && use.end <= scopeOf(n).end)
      .sort((x, y) => scopeOf(y).pos - scopeOf(x).pos)[0];
  const read = (value: ts.Expression, prefix = ""): void => {
    if (ts.isParenthesizedExpression(value)) return read(value.expression, prefix);
    if (ts.isConditionalExpression(value)) return [value.whenTrue, value.whenFalse].forEach((v) => read(v, prefix));
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return read(value.right, prefix);
    if (ts.isObjectLiteralExpression(value)) {
      for (const property of value.properties) {
        if (ts.isSpreadAssignment(property)) read(property.expression, "...");
        else if (property.name && !ts.isComputedPropertyName(property.name)) {
          keys.add(property.name.getText());
          if (ts.isPropertyAssignment(property)) nested(property.initializer, property.name.getText());
        } else dynamic.add(`${path}: ${property.getText()}`);
      }
      return;
    }
    if (ts.isIdentifier(value)) {
      const declaration = resolve(value);
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer) && declaration.initializer.properties.length > 0) return read(declaration.initializer);
      if (declaration?.type && ts.isTypeLiteralNode(declaration.type)) {
        for (const member of declaration.type.members) keys.add(member.name!.getText());
        return;
      }
    }
    dynamic.add(`${path}: ${prefix}${value.getText()}`);
  };
  // meta 값 안의 객체 리터럴(조건식·배열 안 포함). 값이 변수나 호출이면 따라가지 않는다.
  function nested(node: ts.Node, parent: string): void {
    if (!ts.isObjectLiteralExpression(node)) return ts.forEachChild(node, (child) => nested(child, parent));
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) nested(property.expression, parent);
      else {
        const key = `${parent}.${property.name.getText()}`;
        keys.add(key);
        if (ts.isPropertyAssignment(property)) nested(property.initializer, key);
      }
    }
  }
  // 감사 사건은 action을 함께 가진 객체 리터럴이다(record 호출의 인자, access 설정의 반환값).
  for (const node of nodes) {
    if (!ts.isObjectLiteralExpression(node)) continue;
    const named = (name: string) => node.properties.find((p) => p.name?.getText() === name);
    const meta = named("meta");
    if (!named("action") || !meta) continue;
    if (ts.isPropertyAssignment(meta)) read(meta.initializer);
    else if (ts.isShorthandPropertyAssignment(meta)) read(meta.name);
  }
}

describe("감사 meta 키 분류", () => {
  it("값으로 중첩한 객체의 키도 잡는다", () => {
    const keys = new Set<string>();
    const code = `record({ action: "x", meta: { status: ok ? { studentName } : "a", list: [{ deep: { n: 1 } }] } });`;
    collect("sample.ts", keys, new Set(), code);
    expect([...keys].sort()).toEqual(["list", "list.deep", "list.deep.n", "status", "status.studentName"]);
  });

  it("코드가 쓰는 모든 meta 키가 식별값·아님으로 분류돼 있다", () => {
    const keys = new Set<string>();
    const dynamic = new Set<string>();
    for (const file of sources) collect(file, keys, dynamic);
    expect([...dynamic].sort()).toEqual([...DYNAMIC].sort());
    expect([...keys].sort()).toEqual([...new Set([...IDENTIFYING_META_KEYS, ...KEPT])].sort());
    expect(KEPT.filter((key) => (IDENTIFYING_META_KEYS as readonly string[]).includes(key))).toEqual([]);
  });
});
