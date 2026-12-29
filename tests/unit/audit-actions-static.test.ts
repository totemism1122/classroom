import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS } from "@/lib/audit-actions";

// 코드가 기록하는 모든 행위에는 작업 기록 화면의 이름이 있어야 한다(이슈 233). 새 행위가 생기면 src/lib/audit-actions.ts에 더한다.
// record를 가져다 쓰는 파일의 `action` 값을 읽는다. 문자열, 삼항, 상수, 문자열 리터럴 형의 매개변수는 풀어 읽고,
// 그 밖(템플릿 문자열 등)은 읽지 못한 것으로 실패시킨다.

const ROOT = join(import.meta.dirname, "..", "..");
const sources = ["src", "worker/src", "scripts"].flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => `${dir}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("src/generated/") && !file.startsWith("scripts/seed")),
);

type Found = { recorder: boolean; actions: Set<string>; unread: string[] };

function scan(path: string, text: string): Found {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: Found = { recorder: false, actions: new Set(), unread: [] };
  const nodes: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    nodes.push(node);
    ts.forEachChild(node, walk);
  };
  walk(source);

  found.recorder = nodes.some(
    (node) =>
      ts.isImportDeclaration(node) &&
      /modules\/audit(\/index)?$/.test((node.moduleSpecifier as ts.StringLiteral).text) &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some((e) => (e.propertyName ?? e.name).text === "record"),
  );
  if (!found.recorder) return found;

  const literalsOfType = (type: ts.TypeNode | undefined): string[] | null => {
    if (!type) return null;
    const parts = ts.isUnionTypeNode(type) ? [...type.types] : [type];
    const values = parts.map((p) => (ts.isLiteralTypeNode(p) && ts.isStringLiteral(p.literal) ? p.literal.text : null));
    return values.every((v) => v !== null) ? values : null;
  };
  const resolve = (node: ts.Expression): string[] | null => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return resolve(node.expression);
    if (ts.isConditionalExpression(node)) {
      const [a, b] = [resolve(node.whenTrue), resolve(node.whenFalse)];
      return a && b ? [...a, ...b] : null;
    }
    if (ts.isIdentifier(node)) return lookup(node.text, node);
    return null;
  };
  /** 가까운 바깥부터: 함수의 매개변수(리터럴 형), 파일의 const. */
  const lookup = (name: string, from: ts.Node): string[] | null => {
    for (let at: ts.Node | undefined = from.parent; at; at = at.parent) {
      if (ts.isFunctionLike(at)) {
        const param = at.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === name);
        if (param) return literalsOfType(param.type);
      }
    }
    const decl = nodes.find(
      (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && (ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const) !== 0,
    );
    return decl?.initializer ? resolve(decl.initializer) : null;
  };

  for (const node of nodes) {
    let values: string[] | null;
    if (ts.isPropertyAssignment(node) && node.name.getText() === "action") values = resolve(node.initializer);
    else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "action") values = lookup("action", node);
    else continue;
    if (values) for (const v of values) found.actions.add(v);
    else found.unread.push(`${path}: ${node.getText()}`);
  }
  return found;
}

const scanned = sources.map((path) => ({ path, text: readFileSync(join(ROOT, path), "utf8") }));
const results = scanned.map(({ path, text }) => ({ path, ...scan(path, text) }));
const recorders = results.filter((r) => r.recorder);
const recorded = new Set(recorders.flatMap((r) => [...r.actions]));

describe("작업 기록 행위의 이름", () => {
  it("읽지 못하는 action 값이 없고, 기록하는 파일마다 행위를 하나 이상 읽는다", () => {
    expect(recorders.flatMap((r) => r.unread)).toEqual([]);
    expect(recorders.filter((r) => r.actions.size === 0).map((r) => r.path)).toEqual([]);
  });

  it("코드가 기록하는 모든 행위에 이름이 있다", () => {
    expect(recorded.size).toBeGreaterThan(40);
    for (const name of ["sheet.export_images", "ai.budget.stop", "audit.prune", "access.windows", "teacher.create_owner"]) expect(recorded, name).toContain(name);
    expect([...recorded].filter((action) => !Object.hasOwn(AUDIT_ACTIONS, action))).toEqual([]);
  });

  it("감사 표에 직접 쓰는 곳은 audit 모듈뿐이다(이 검사를 비켜 갈 수 없게)", () => {
    const direct = scanned.filter(({ text }) => /auditLog\.(create|createMany|createManyAndReturn|upsert)\(/.test(text)).map((s) => s.path);
    expect(direct).toEqual(["src/modules/audit/index.ts"]);
  });

  it("검사기 자체: 상수·삼항·리터럴 형은 읽고 템플릿 문자열은 읽지 못한 것으로 잡는다", () => {
    const found = scan(
      "x.ts",
      'import { record } from "@/modules/audit";\nconst A = "a.one";\nconst f = (action: "a.two" | "a.three") => record({ action });\nrecord({ action: A });\nrecord({ action: ok ? "a.four" : "a.five" });\nrecord({ action: `a.${kind}` });\n',
    );
    expect([...found.actions].sort()).toEqual(["a.five", "a.four", "a.one", "a.three", "a.two"]);
    expect(found.unread).toEqual(["x.ts: action: `a.${kind}`"]);
  });
});
