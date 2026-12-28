import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isAdminRoute, routeFiles, urlSegments } from "./support/route-files";

// ADR 0022 6절: 학생이 엔트리를 쓰는 모든 라우트는 가드 다음에 시간대 검사를 직접 한다.
//   export const PATCH = apiRoute(async (req, { params }) => {
//     await requireStudent((await params).courseId);
//     const entry = …소유자 조건(studentId = 세션 학생)으로 조회… // tab은 이 조회의 템플릿 mode에서 얻는다
//     if (!(await isOpen((await params).courseId, tab, new Date()))) throw new HttpError(423, "…", "closed");
//     ...
//   });
// 3단계의 isOpen은 항상 true인 자리 구현이라, 연결이 빠져도 3단계 시험은 모두 통과한다. 이 시험이 연결 누락을 막는다(4단계는 isOpen 안만 채운다).
// 한계: 호출이 있고 가드 뒤인지까지만 본다. isOpen이 쓰기보다 앞인지는 정적으로 보지 않는다(코드 리뷰, ADR 0022 6절).
// 반대로 교사의 엔트리 쓰기(채점은 마감 뒤에 한다)는 isOpen을 부르지 않는다.

const ACCESS_MODULE = "@/modules/access";
const OPEN_FN = "isOpen";
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const COURSE_SEGMENT = "[courseId]";
/** 엔트리를 다루는 경로: [courseId] 뒤에 이 세그먼트가 나온다(entries/…, templates/[templateId]/entry). 첨부·제출·메모도 entries 아래다. */
const ENTRY_SEGMENTS = new Set(["entries", "entry"]);

type EntryRouteKind = "student" | "admin" | "outside-course";

/**
 * 엔트리 경로면 누구의 라우트인지(학생·교사), 아니면 null. route는 src/app 기준 디렉터리 경로.
 * admin이 아닌 경로에 entries·entry가 있는데 [courseId]가 없으면 "outside-course"(위반: 엔트리 경로는 courses/[courseId] 아래, ADR 0022 5절).
 */
function entryRouteKind(route: string): EntryRouteKind | null {
  const segments = urlSegments(route);
  const at = segments.indexOf(COURSE_SEGMENT);
  if (at < 0) return !isAdminRoute(route) && segments.some((seg) => ENTRY_SEGMENTS.has(seg)) ? "outside-course" : null;
  if (!segments.slice(at + 1).some((seg) => ENTRY_SEGMENTS.has(seg))) return null;
  return isAdminRoute(route) ? "admin" : "student";
}

type FnLike = ts.FunctionExpression | ts.ArrowFunction;
const isFnLike = (node: ts.Node | undefined): node is FnLike => !!node && (ts.isFunctionExpression(node) || ts.isArrowFunction(node));

const hasExport = (node: ts.Node) => !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** `isOpen`이 지정 모듈에서 원래 이름으로 import됐는가(별칭·type-only 불가). */
function importsIsOpen(sf: ts.SourceFile): boolean {
  return sf.statements.some(
    (stmt) =>
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === ACCESS_MODULE &&
      !stmt.importClause?.isTypeOnly &&
      !!stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings) &&
      stmt.importClause.namedBindings.elements.some((el) => !el.isTypeOnly && !el.propertyName && el.name.text === OPEN_FN),
  );
}

const unwrap = (expr: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(expr) ? unwrap(expr.expression) : expr);

/** `await isOpen(a, b, c)` 호출인가(인자 셋: courseId, tab, now). */
function isAwaitedOpenCall(expr: ts.Expression): boolean {
  const e = unwrap(expr);
  if (!ts.isAwaitExpression(e)) return false;
  const call = unwrap(e.expression);
  return ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === OPEN_FN && call.arguments.length === 3;
}

/** then 분기가 throw 하나이거나 블록의 마지막 문장이 throw일 때만(앞선 return·중첩 if 안의 throw로는 닫힘이 보장되지 않는다). */
const endsWithThrow = (node: ts.Statement): boolean =>
  ts.isThrowStatement(node) || (ts.isBlock(node) && node.statements.length > 0 && ts.isThrowStatement(node.statements[node.statements.length - 1]));

/** 본문의 최상위 문장 중 `if (!(await isOpen(…))) { …throw… }`의 위치(없으면 -1). */
function openGuardIndex(body: ts.Block, courseArg: string): number {
  return body.statements.findIndex((stmt) => {
    if (!ts.isIfStatement(stmt)) return false;
    const cond = unwrap(stmt.expression);
    if (!ts.isPrefixUnaryExpression(cond) || cond.operator !== ts.SyntaxKind.ExclamationToken || !isAwaitedOpenCall(cond.operand)) return false;
    const call = unwrap((unwrap(cond.operand) as ts.AwaitExpression).expression) as ts.CallExpression;
    // 첫 인자는 가드에 넘긴 courseId와 같은 식이어야 한다(다른 강좌의 시간표로 검사하지 못하게).
    return call.arguments[0].getText() === courseArg && endsWithThrow(stmt.thenStatement);
  });
}

/** 본문 첫 문장의 `await requireX(arg)`에서 arg의 소스 텍스트. 모양이 다르면 undefined. */
function guardArg(body: ts.Block): string | undefined {
  const first = body.statements[0];
  let expr: ts.Expression | undefined;
  if (first && ts.isExpressionStatement(first)) expr = first.expression;
  else if (first && ts.isVariableStatement(first)) expr = first.declarationList.declarations[0]?.initializer;
  const call = expr && ts.isAwaitExpression(expr) ? expr.expression : undefined;
  return call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text.startsWith("require") ? call.arguments[0]?.getText() : undefined;
}

const mentionsIsOpen = (sf: ts.SourceFile): boolean => {
  const visit = (node: ts.Node): boolean => (ts.isIdentifier(node) && node.text === OPEN_FN) || (ts.forEachChild(node, (c) => (visit(c) ? true : undefined)) ?? false);
  return visit(sf);
};

/** 한 route 파일의 위반 목록. 엔트리 경로가 아니면 검사하지 않는다. */
function findEntryWriteViolations(source: string, route: string): string[] {
  const kind = entryRouteKind(route);
  if (!kind) return [];
  if (kind === "outside-course") return ["엔트리 경로는 courses/[courseId] 아래여야 함(강좌 가드를 걸 수 없다, ADR 0022 5절)"];
  const sf = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];

  if (kind === "admin") {
    // 교사의 쓰기는 학생의 열람 시간대와 무관하다. 채점·재작성 허용이 마감 뒤에 막히면 안 된다.
    if (mentionsIsOpen(sf)) violations.push(`교사 엔트리 라우트는 ${OPEN_FN}을 쓰지 않는다(채점은 마감 뒤에 한다)`);
    return violations;
  }

  const imported = importsIsOpen(sf);
  for (const stmt of sf.statements) {
    if (!hasExport(stmt)) continue;
    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? "default";
      if (WRITE_METHODS.has(name) || name === "default") violations.push(`${name}: function 선언은 인식하지 못함. export const ${name} = apiRoute(...)만 허용`);
      continue;
    }
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !WRITE_METHODS.has(decl.name.text)) continue;
      const method = decl.name.text;
      const init = decl.initializer;
      const fn = init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "apiRoute" ? init.arguments[0] : undefined;
      if (!isFnLike(fn) || !fn.body || !ts.isBlock(fn.body)) {
        violations.push(`${method}: apiRoute(함수 본문) 모양이 아니라 ${OPEN_FN} 호출을 확인할 수 없음`);
        continue;
      }
      if (!imported) {
        violations.push(`${method}: ${OPEN_FN}가 ${ACCESS_MODULE}에서 import되지 않음`);
        continue;
      }
      const courseArg = guardArg(fn.body);
      if (courseArg === undefined) {
        violations.push(`${method}: 첫 문장이 'await requireX(courseId)' 모양이 아니라 ${OPEN_FN}의 courseId를 대조할 수 없음`);
        continue;
      }
      const at = openGuardIndex(fn.body, courseArg);
      if (at < 0) violations.push(`${method}: 본문 최상위에 'if (!(await ${OPEN_FN}(<가드와 같은 courseId>, tab, now))) throw …'가 없음`);
    }
  }
  return violations;
}

const routeSource = (kind: "student" | "admin", method: string, body: string, imports = `import { isOpen } from "@/modules/access";`) => `
import { apiRoute, HttpError } from "@/lib/errors";
import { ${kind === "admin" ? "requireTeacher" : "requireStudent"} } from "@/modules/auth/guards";
${imports}
export const ${method} = apiRoute(async (req, { params }) => {
  ${body}
});`;

const STUDENT_OK = `await requireStudent((await params).courseId);
  if (!(await isOpen((await params).courseId, "assessment", new Date()))) throw new HttpError(423, "열려 있지 않습니다.", "closed");
  return Response.json({});`;

describe("엔트리 경로 판정 (고정 예제)", () => {
  it("학생 엔트리 경로", () => {
    for (const r of [
      "api/courses/[courseId]/entries/[entryId]",
      "api/courses/[courseId]/entries/[entryId]/submit",
      "api/courses/[courseId]/entries/[entryId]/attachments",
      "api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]",
      "api/courses/[courseId]/templates/[templateId]/entry",
      "api/(v1)/courses/[courseId]/entries/mine",
    ]) {
      expect(entryRouteKind(r), r).toBe("student");
    }
  });

  it("교사 엔트리 경로", () => {
    for (const r of [
      "api/admin/courses/[courseId]/entries/[entryId]",
      "api/admin/courses/[courseId]/entries/[entryId]/reopen",
      "api/admin/courses/[courseId]/entries/[entryId]/notes",
      "api/admin/courses/[courseId]/templates/[templateId]/entries",
      "admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]",
    ]) {
      expect(entryRouteKind(r), r).toBe("admin");
    }
  });

  it("강좌 밖의 학생 엔트리 경로는 위반이다 (courses/[courseId] 아래여야 한다)", () => {
    for (const r of ["api/entries/[entryId]", "api/entries/[entryId]/submit", "api/templates/[templateId]/entry", "api/me/entry"]) {
      expect(entryRouteKind(r), r).toBe("outside-course");
      expect(findEntryWriteViolations(`export const GET = 1;`, r), r).toEqual([expect.stringContaining("courses/[courseId] 아래")]);
    }
    // 교사 경로는 ADR 0010의 가드 규칙이 따로 본다
    expect(entryRouteKind("api/admin/entries/[entryId]")).toBeNull();
  });

  it("엔트리와 무관한 경로는 대상이 아니다 (템플릿 목록·자료·문항·강좌 밖)", () => {
    for (const r of [
      "api/courses/[courseId]/templates",
      "api/courses/[courseId]/materials/[materialId]",
      "api/courses/[courseId]/problems/[problemId]/answer",
      "api/admin/courses/[courseId]/templates/[templateId]/export.xlsx",
      "api/admin/library",
      "api/me",
    ]) {
      expect(entryRouteKind(r), r).toBeNull();
    }
  });
});

describe("학생 엔트리 쓰기 라우트의 isOpen 검사 (고정 예제)", () => {
  const student = "api/courses/[courseId]/entries/[entryId]";

  it("가드 뒤에서 결과를 쓰며 부르면 통과한다", () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) expect(findEntryWriteViolations(routeSource("student", method, STUDENT_OK), student), method).toEqual([]);
  });

  it("isOpen을 부르지 않으면 실패한다", () => {
    const src = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  return Response.json({});`);
    expect(findEntryWriteViolations(src, student)).toEqual([expect.stringContaining("PATCH: 본문 최상위에")]);
  });

  it("import만 하고 부르지 않으면 실패한다", () => {
    const src = routeSource("student", "POST", `await requireStudent((await params).courseId);\n  return Response.json({});`);
    expect(findEntryWriteViolations(src, student)).not.toEqual([]);
  });

  it("결과를 쓰지 않는 호출은 실패한다 (await만 하고 버림)", () => {
    const src = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  await isOpen((await params).courseId, "assessment", new Date());`);
    expect(findEntryWriteViolations(src, student)).not.toEqual([]);
  });

  it("await 없이 부르면 실패한다 (Promise는 항상 참이라 닫혀 있어도 통과한다)", () => {
    const src = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  if (!isOpen((await params).courseId, "assessment", new Date())) throw new HttpError(423, "x");`);
    expect(findEntryWriteViolations(src, student)).not.toEqual([]);
  });

  it("조건이 거꾸로이거나 throw가 없으면 실패한다", () => {
    const reversed = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  if (await isOpen((await params).courseId, "assessment", new Date())) throw new HttpError(423, "x");`);
    const noThrow = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  if (!(await isOpen((await params).courseId, "assessment", new Date()))) return Response.json({});`);
    expect(findEntryWriteViolations(reversed, student)).not.toEqual([]);
    expect(findEntryWriteViolations(noThrow, student)).not.toEqual([]);
  });

  it("분기·반복 안에 숨겨 부르면 실패한다 (최상위 문장이어야 한다)", () => {
    const src = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  if (params) { if (!(await isOpen((await params).courseId, "assessment", new Date()))) throw new HttpError(423, "x"); }`);
    expect(findEntryWriteViolations(src, student)).not.toEqual([]);
  });

  it("가드보다 앞에서 부르면 실패한다", () => {
    const src = routeSource("student", "PATCH", `if (!(await isOpen((await params).courseId, "assessment", new Date()))) throw new HttpError(423, "x");\n  await requireStudent((await params).courseId);`);
    expect(findEntryWriteViolations(src, student)).toEqual([expect.stringContaining("첫 문장이")]); // 첫 문장이 가드가 아니면 대조 자체가 안 된다
  });

  it("throw는 then 분기가 throw 하나이거나 블록의 마지막 문장일 때만 인정한다", () => {
    const guard = `await requireStudent((await params).courseId);\n  `;
    const open = `!(await isOpen((await params).courseId, "assessment", new Date()))`;
    const ok = [`if (${open}) throw new HttpError(423, "x");`, `if (${open}) { console.log("닫힘"); throw new HttpError(423, "x"); }`];
    const bad = [
      `if (${open}) { throw new HttpError(423, "x"); console.log("뒤"); }`,
      `if (${open}) { if (params) throw new HttpError(423, "x"); }`,
      `if (${open}) { return Response.json({}); }`,
      `if (${open}) {}`,
    ];
    for (const body of ok) expect(findEntryWriteViolations(routeSource("student", "PATCH", guard + body), student), body).toEqual([]);
    for (const body of bad) expect(findEntryWriteViolations(routeSource("student", "PATCH", guard + body), student), body).not.toEqual([]);
  });

  it("isOpen의 첫 인자는 가드에 넘긴 courseId와 같은 식이어야 한다", () => {
    const other = `await requireStudent((await params).courseId);\n  if (!(await isOpen("other", "assessment", new Date()))) throw new HttpError(423, "x");`;
    expect(findEntryWriteViolations(routeSource("student", "PATCH", other), student)).not.toEqual([]);
    const sameIdent = `const { courseId } = await params;\n  await requireStudent(courseId);\n  if (!(await isOpen(courseId, "assessment", new Date()))) throw new HttpError(423, "x");`;
    // 첫 문장이 가드가 아니면 대조할 수 없어 실패한다(ADR 0010의 첫 줄 가드 규칙)
    expect(findEntryWriteViolations(routeSource("student", "PATCH", sameIdent), student)).not.toEqual([]);
    const ident = `await requireStudent(courseId);\n  if (!(await isOpen(courseId, "assessment", new Date()))) throw new HttpError(423, "x");`;
    expect(findEntryWriteViolations(routeSource("student", "PATCH", ident), student)).toEqual([]);
  });

  it("지정 모듈이 아닌 곳의 isOpen·별칭·같은 이름의 로컬 함수는 인정하지 않는다", () => {
    for (const imports of [
      `import { isOpen } from "@/lib/open";`,
      `import { isOpen as isOpenNow } from "@/modules/access";`,
      `import type { isOpen } from "@/modules/access";`,
      `const isOpen = async (..._a: unknown[]) => true;`,
    ]) {
      expect(findEntryWriteViolations(routeSource("student", "PATCH", STUDENT_OK, imports), student), imports).not.toEqual([]);
    }
  });

  it("인자가 셋이 아니면 실패한다 (courseId, tab, now)", () => {
    const src = routeSource("student", "PATCH", `await requireStudent((await params).courseId);\n  if (!(await isOpen((await params).courseId, "assessment"))) throw new HttpError(423, "x");`);
    expect(findEntryWriteViolations(src, student)).not.toEqual([]);
  });

  it("함수 선언·apiRoute 밖 핸들러처럼 확인할 수 없는 모양은 실패한다", () => {
    expect(findEntryWriteViolations(`export async function PATCH() { return Response.json({}); }`, student)).not.toEqual([]);
    expect(findEntryWriteViolations(`export const PATCH = async () => Response.json({});`, student)).not.toEqual([]);
  });

  it("읽기 핸들러(GET)는 검사하지 않는다 (같은 파일의 쓰기 핸들러는 검사한다)", () => {
    const get = routeSource("student", "GET", `await requireStudent((await params).courseId);\n  return Response.json({});`);
    expect(findEntryWriteViolations(get, student)).toEqual([]);
    const mixed = `${get}\nexport const POST = apiRoute(async () => { await requireStudent("c"); return Response.json({}); });`;
    expect(findEntryWriteViolations(mixed, student)).not.toEqual([]);
  });

  it("엔트리 경로가 아니면 isOpen이 없어도 상관하지 않는다", () => {
    const src = routeSource("student", "POST", `await requireStudent((await params).courseId);\n  return Response.json({});`);
    expect(findEntryWriteViolations(src, "api/courses/[courseId]/problems/[problemId]/answer")).toEqual([]);
  });
});

describe("교사 엔트리 쓰기 라우트는 isOpen을 부르지 않는다 (고정 예제)", () => {
  const admin = "api/admin/courses/[courseId]/entries/[entryId]";
  const teacherBody = `await requireTeacher((await params).courseId);\n  return Response.json({});`;

  it("부르지 않으면 통과한다", () => {
    expect(findEntryWriteViolations(routeSource("admin", "PATCH", teacherBody, ""), admin)).toEqual([]);
  });

  it("import하거나 부르면 실패한다", () => {
    expect(findEntryWriteViolations(routeSource("admin", "PATCH", teacherBody), admin)).not.toEqual([]);
    const called = routeSource("admin", "POST", `await requireTeacher((await params).courseId);\n  await isOpen((await params).courseId, "assessment", new Date());`, "");
    expect(findEntryWriteViolations(called, admin)).not.toEqual([]);
  });
});

describe("실제 라우트 (src/app)", () => {
  const appDir = join(import.meta.dirname, "..", "..", "src", "app");
  const files = routeFiles(appDir).map((file) => ({ file, route: relative(appDir, file).split(sep).slice(0, -1).join("/") }));
  const entryRoutes = files.filter((f) => entryRouteKind(f.route));

  it("엔트리 라우트는 모두 isOpen 규칙을 지킨다 (학생 쓰기는 호출, 교사 쓰기는 미호출)", () => {
    const failures = entryRoutes.flatMap((f) => findEntryWriteViolations(readFileSync(f.file, "utf8"), f.route).map((v) => `${f.route}: ${v}`));
    expect(failures).toEqual([]);
  });

  it("이슈 107의 엔트리 라우트를 실제로 찾아 검사한다 (학생 쓰기 셋, 교사 재작성 허용)", () => {
    const kinds = Object.fromEntries(entryRoutes.map((f) => [f.route, entryRouteKind(f.route)]));
    expect(kinds).toMatchObject({
      "api/courses/[courseId]/entries/mine": "student",
      "api/courses/[courseId]/entries/[entryId]": "student",
      "api/courses/[courseId]/entries/[entryId]/submit": "student",
      "api/courses/[courseId]/templates/[templateId]/entry": "student",
      "api/admin/courses/[courseId]/entries/[entryId]/reopen": "admin",
    });
    // 쓰기 핸들러가 있는 학생 라우트는 실제로 isOpen을 import한다(고정 예제가 아니라 파일을 읽어 확인).
    for (const route of ["api/courses/[courseId]/entries/[entryId]", "api/courses/[courseId]/entries/[entryId]/submit", "api/courses/[courseId]/templates/[templateId]/entry"]) {
      const source = readFileSync(join(appDir, route, "route.ts"), "utf8");
      expect(source, route).toContain("await isOpen(");
      // 실제 파일에서 검사 줄만 지우면 위반으로 잡힌다(규칙이 이 파일들에 실제로 걸려 있다).
      expect(findEntryWriteViolations(source.replace(/^\s*if \(!\(await isOpen.*$/m, ""), route), route).not.toEqual([]);
    }
  });

  it("이슈 109의 첨부 쓰기 라우트(POST 업로드·DELETE)도 학생 엔트리 쓰기 라우트로 잡혀 isOpen 검사를 요구받고, 교사 첨부 읽기는 isOpen을 쓰지 않는다", () => {
    const upload = "api/courses/[courseId]/entries/[entryId]/attachments";
    const item = `${upload}/[attachmentId]`;
    const adminItem = "api/admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]";
    const first = "api/courses/[courseId]/templates/[templateId]/entry/attachments"; // 엔트리가 없을 때의 업로드
    expect(Object.fromEntries(entryRoutes.filter((f) => f.route.includes("attachments")).map((f) => [f.route, entryRouteKind(f.route)]))).toEqual({ [upload]: "student", [item]: "student", [first]: "student", [adminItem]: "admin" });
    for (const [route, method] of [[upload, "POST"], [item, "DELETE"], [first, "POST"]]) {
      const source = readFileSync(join(appDir, route, "route.ts"), "utf8");
      expect(source, `${route} ${method}`).toContain(`export const ${method} = apiRoute(`);
      expect(findEntryWriteViolations(source, route), route).toEqual([]);
      // 검사 줄만 지우면 위반으로 잡힌다(규칙이 이 파일들에 실제로 걸려 있다).
      expect(findEntryWriteViolations(source.replace(/^\s*if \(!\(await isOpen.*$/gm, ""), route), `${route} 검사 없음`).not.toEqual([]);
    }
    expect(readFileSync(join(appDir, adminItem, "route.ts"), "utf8")).not.toContain("isOpen");
  });

  it("route 파일을 찾아 오고(src/app 전체), 엔트리 경로 판정이 실제 경로 모양에 걸린다", () => {
    expect(files.length).toBeGreaterThan(30);
    expect(files.map((f) => f.route)).toEqual(expect.arrayContaining(["api/courses/[courseId]/materials", "api/admin/courses/[courseId]/students"]));
    for (const f of entryRoutes) expect(f.route).toMatch(/\[courseId\]/);
  });
});
