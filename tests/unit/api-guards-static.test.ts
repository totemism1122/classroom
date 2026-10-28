import { readdirSync, statSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 절대 규칙 1: 모든 API 라우트 핸들러의 첫 문장은 `await requireStudent(...)` / `await requireTeacher(...)`.
// 예외는 ADR 0010의 auth/**와 health뿐이다. 이 목록을 늘리려면 ADR을 먼저 고쳐야 한다.
const ALLOWED_ROUTES = (route: string) => route === "health" || route.startsWith("auth/");

const METHODS = new Set(["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"]);
const GUARDS = new Set(["requireStudent", "requireTeacher"]);
const WRAPPER = "apiRoute"; // src/lib/errors.ts. 콜백의 첫 문장이 가드여야 한다.

type FnLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

function isFnLike(node: ts.Node | undefined): node is FnLike {
  return !!node && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node));
}

function isGuardStatement(stmt: ts.Statement | undefined): boolean {
  if (!stmt) return false;
  let expr: ts.Expression | undefined;
  if (ts.isExpressionStatement(stmt)) expr = stmt.expression;
  else if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
    expr = stmt.declarationList.declarations[0].initializer;
  }
  if (!expr || !ts.isAwaitExpression(expr)) return false;
  const call = expr.expression;
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && GUARDS.has(call.expression.text);
}

// 핸들러 함수 본문을 찾는다. 인식할 수 없는 형태면 undefined (= 위반으로 처리).
function handlerFunction(init: ts.Node | undefined): FnLike | undefined {
  if (isFnLike(init)) return init;
  if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === WRAPPER) {
    const [first] = init.arguments;
    return isFnLike(first) ? first : undefined;
  }
  return undefined;
}

function firstStatementIsGuard(fn: FnLike | undefined): boolean {
  if (!fn || !fn.body || !ts.isBlock(fn.body)) return false;
  return isGuardStatement(fn.body.statements[0]);
}

function findViolations(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const found = new Set<string>();
  const hasExport = (n: ts.Node) => ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export;

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && hasExport(stmt) && stmt.name && METHODS.has(stmt.name.text)) {
      found.add(stmt.name.text);
      if (!firstStatementIsGuard(stmt)) violations.push(`${stmt.name.text}: 첫 문장이 가드가 아님`);
    } else if (ts.isVariableStatement(stmt) && hasExport(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !METHODS.has(d.name.text)) continue;
        found.add(d.name.text);
        if (!firstStatementIsGuard(handlerFunction(d.initializer))) {
          violations.push(`${d.name.text}: 첫 문장이 가드가 아니거나 인식할 수 없는 형태`);
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      // export { GET } from "…" / export { GET } 는 본문을 볼 수 없으므로 거부한다.
      const named = stmt.exportClause && ts.isNamedExports(stmt.exportClause) ? stmt.exportClause.elements : [];
      for (const el of named) {
        if (METHODS.has(el.name.text)) violations.push(`${el.name.text}: 재export는 검사할 수 없음`);
      }
    }
  }
  if (found.size === 0 && violations.length === 0) violations.push("핸들러 export가 없음");
  return violations;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return name === "route.ts" ? [path] : [];
  });
}

const apiDir = join(import.meta.dirname, "..", "..", "src", "app", "api");

describe("API 라우트 첫 문장 가드 (정적 검사, ADR 0010)", () => {
  const files = routeFiles(apiDir).map((file) => ({
    file,
    route: relative(apiDir, file).split(sep).slice(0, -1).join("/"),
  }));

  it("검사 대상 라우트를 찾는다", () => {
    expect(files.map((f) => f.route)).toEqual(expect.arrayContaining(["health", "me", "admin/me"]));
  });

  it("허용 목록 밖의 모든 핸들러는 첫 문장이 requireStudent/requireTeacher다", () => {
    const failures = files
      .filter((f) => !ALLOWED_ROUTES(f.route))
      .flatMap((f) => findViolations(f.file, readFileSync(f.file, "utf8")).map((v) => `${f.route}: ${v}`));
    expect(failures).toEqual([]);
  });

  it("허용 목록은 auth/**와 health뿐이다", () => {
    expect(["health", "auth/student", "auth/teacher/totp", "auth/logout"].every(ALLOWED_ROUTES)).toBe(true);
    expect(["me", "admin/me", "authx/foo", "health/deep", "admin/auth/x"].some(ALLOWED_ROUTES)).toBe(false);
  });
});

describe("검사기 자체 (fixture)", () => {
  const ok = [
    `export async function GET() { const s = await requireStudent(); return Response.json(s); }`,
    `export async function POST(req: Request) { await requireTeacher("c"); return Response.json({}); }`,
    `export const GET = apiRoute(async () => { const s = await requireStudent(id); return Response.json(s); });`,
    `export const PATCH = async () => { await requireStudent(); return new Response(); };`,
    `export const dynamic = "force-dynamic"; export async function GET() { await requireTeacher(); return new Response(); }`,
  ];
  const bad: [string, string][] = [
    ["가드 없음", `export async function GET() { return Response.json({}); }`],
    ["가드가 두 번째 문장", `export async function GET() { const x = 1; await requireStudent(); return Response.json(x); }`],
    ["await 없음", `export async function GET() { requireStudent(); return Response.json({}); }`],
    ["다른 함수 호출", `export async function GET() { await requireAdmin(); return Response.json({}); }`],
    ["래퍼 콜백에 가드 없음", `export const GET = apiRoute(async () => { return Response.json({}); });`],
    ["알 수 없는 래퍼", `export const GET = otherWrapper(async () => { await requireStudent(); return new Response(); });`],
    ["식 본문 화살표", `export const GET = async () => Response.json({});`],
    ["여러 핸들러 중 하나만 가드", `export async function GET() { await requireStudent(); return new Response(); }\nexport async function DELETE() { return new Response(); }`],
    ["재export", `export { GET } from "./other";`],
    ["핸들러 없음", `export const dynamic = "force-dynamic";`],
  ];

  it.each(ok)("가드가 있으면 통과: %s", (source) => {
    expect(findViolations("route.ts", source)).toEqual([]);
  });

  it.each(bad)("위반을 잡는다: %s", (_name, source) => {
    expect(findViolations("route.ts", source).length).toBeGreaterThan(0);
  });
});
