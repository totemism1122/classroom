import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// 절대 규칙 1의 화면 쪽: 보호 화면(학생 강좌, 교사 관리자 패널)의 모든 page.tsx·layout.tsx는 첫 await가 화면 가드여야 한다(ADR 0015).
// 레이아웃의 가드는 페이지를 보호하지 않으므로(둘은 독립적으로 렌더된다) 파일마다 따로 검사한다.
// 허용되는 모양: 기본 export 함수에서, `await params`·`await searchParams`(식별자) 외의 await보다 먼저
//   await requireStudentPage(...) / await requireTeacherPage(...)  (modules/auth/page-guards에서 import)
//   또는 이를 감싼 같은 폴더의 context 함수 await getStudentContext(...) / await getTeacherContext(...)
// 가 나와야 한다. context 함수 파일(student-context.ts, teacher-context.ts)은 cache()로 감싼 함수의 첫 await가 requireXPage여야 한다.

const root = join(import.meta.dirname, "..", "..");
const appDir = join(root, "src", "app");
const PAGE_GUARD_MODULE = "@/modules/auth/page-guards";

type Scope = { dir: string; guards: Record<string, string>; contextFile: string };
const SCOPES: Scope[] = [
  {
    dir: join(appDir, "(student)", "courses", "[courseId]"),
    guards: { requireStudentPage: PAGE_GUARD_MODULE, getStudentContext: "./student-context" },
    contextFile: "student-context.ts",
  },
  {
    dir: join(appDir, "admin", "(panel)"),
    // requireCoursePage·requireOwnerPage: 교사 세션이 아니면 로그인으로, 내 강좌가 아니거나 owner가 아니면 403 화면(ADR 0016)
    guards: { requireTeacherPage: PAGE_GUARD_MODULE, requireCoursePage: PAGE_GUARD_MODULE, requireOwnerPage: PAGE_GUARD_MODULE, getTeacherContext: "./teacher-context" },
    contextFile: "teacher-context.ts",
  },
];
const PRE_GUARD_AWAITABLE = new Set(["params", "searchParams"]);

function filesIn(dir: string, pattern: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesIn(path, pattern);
    return pattern.test(name) ? [path] : [];
  });
}

/** import { name } from "module" 형태의 바인딩만 모은다(별칭·type-only·default는 제외). */
function genuineImports(sf: ts.SourceFile): Map<string, string> {
  const imports = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      if (!el.isTypeOnly && !el.propertyName) imports.set(el.name.text, stmt.moduleSpecifier.text);
    }
  }
  return imports;
}

function awaitsIn(node: ts.Node): ts.AwaitExpression[] {
  const found: ts.AwaitExpression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isAwaitExpression(n)) found.push(n);
    // 중첩 함수 안의 await는 이 함수의 실행 순서와 무관하다
    if (ts.isFunctionLike(n) && n !== node) return;
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** 본문(문 목록)에서 첫 await가 허용된 가드 호출인지 본다. 위반 사유 목록을 돌려준다. */
function checkBody(body: ts.Block, guards: Record<string, string>, imports: Map<string, string>): string[] {
  for (const stmt of body.statements) {
    for (const aw of awaitsIn(stmt)) {
      const operand = aw.expression;
      if (ts.isIdentifier(operand) && PRE_GUARD_AWAITABLE.has(operand.text)) continue; // await params / await searchParams
      if (ts.isCallExpression(operand) && ts.isIdentifier(operand.expression)) {
        const name = operand.expression.text;
        const expectedModule = guards[name];
        if (expectedModule === undefined) return [`첫 await가 화면 가드가 아님: ${operand.getText()}`];
        if (imports.get(name) !== expectedModule) return [`${name}이(가) ${expectedModule}에서 import되지 않음`];
        return [];
      }
      return [`첫 await가 화면 가드가 아님: ${aw.getText()}`];
    }
  }
  return ["가드 호출(await requireXPage/…Context)이 없음"];
}

function checkPageSource(fileName: string, source: string, guards: Record<string, string>): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const imports = genuineImports(sf);
  const fn = sf.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) &&
      !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !!s.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
  );
  if (!fn?.body) return ["export default async function이 없음"];
  if (!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return ["기본 export 함수가 async가 아님(가드를 await할 수 없음)"];
  return checkBody(fn.body, guards, imports);
}

/** context 파일: export const getXContext = cache(async (…) => { await requireXPage(…) … }) */
function checkContextSource(fileName: string, source: string, exportName: string, guardName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = genuineImports(sf);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== exportName) continue;
      let init = d.initializer;
      if (init && ts.isCallExpression(init) && init.arguments.length === 1) init = init.arguments[0]; // cache(...)
      if (!init || !(ts.isArrowFunction(init) || ts.isFunctionExpression(init)) || !ts.isBlock(init.body)) {
        return [`${exportName}: cache(async (…) => { … }) 형태가 아님`];
      }
      return checkBody(init.body, { [guardName]: PAGE_GUARD_MODULE }, imports);
    }
  }
  return [`${exportName}을(를) 찾을 수 없음`];
}

describe("화면 가드 정적 검사 (ADR 0015)", () => {
  for (const scope of SCOPES) {
    const label = relative(root, scope.dir).split(sep).join("/");

    it(`${label}: 모든 page·layout의 첫 await가 화면 가드다`, () => {
      const files = filesIn(scope.dir, /^(page|layout)\.tsx$/);
      expect(files.length, "검사할 page·layout이 하나도 없다(경로가 바뀌었나?)").toBeGreaterThanOrEqual(2);
      expect(files.some((f) => f.endsWith("page.tsx"))).toBe(true);
      expect(files.some((f) => f.endsWith("layout.tsx"))).toBe(true);
      const violations = files.flatMap((file) =>
        checkPageSource(file, readFileSync(file, "utf8"), scope.guards).map((v) => `${relative(root, file)}: ${v}`),
      );
      expect(violations).toEqual([]);
    });

    it(`${label}: context 함수는 첫 await가 requireXPage다`, () => {
      const file = join(scope.dir, scope.contextFile);
      const exportName = scope.contextFile.startsWith("student") ? "getStudentContext" : "getTeacherContext";
      const guardName = scope.contextFile.startsWith("student") ? "requireStudentPage" : "requireTeacherPage";
      expect(checkContextSource(file, readFileSync(file, "utf8"), exportName, guardName)).toEqual([]);
    });
  }

  describe("검사기 자체 (위반 모양을 잡는다)", () => {
    const guards = { requireStudentPage: PAGE_GUARD_MODULE, getStudentContext: "./student-context" };
    const header = `import { requireStudentPage } from "${PAGE_GUARD_MODULE}";\nimport { getStudentContext } from "./student-context";\nimport { db } from "@/lib/db";\n`;
    const check = (body: string, extraHeader = "") => checkPageSource("x.tsx", `${header}${extraHeader}${body}`, guards);

    it("올바른 모양은 통과한다", () => {
      expect(check(`export default async function P({ params }) { const { id } = await params; const me = await getStudentContext(id); return null; }`)).toEqual([]);
      expect(check(`export default async function P() { await requireStudentPage("c"); await db.x(); return null; }`)).toEqual([]);
    });

    it("가드 앞에 다른 await가 있으면 위반", () => {
      expect(check(`export default async function P() { const rows = await db.student.findMany(); await requireStudentPage("c"); return null; }`)).not.toEqual([]);
    });

    it("가드가 없으면 위반", () => {
      expect(check(`export default async function P() { return null; }`)).not.toEqual([]);
      expect(check(`export default async function P() { await db.x(); return null; }`)).not.toEqual([]);
    });

    it("async가 아니거나 기본 export 함수가 아니면 위반", () => {
      expect(check(`export default function P() { return null; }`)).not.toEqual([]);
      expect(check(`const P = async () => { await requireStudentPage("c"); }; export default P;`)).not.toEqual([]);
    });

    it("가드를 다른 모듈에서 import했거나 별칭이면 위반", () => {
      const fake = checkPageSource(
        "x.tsx",
        `import { requireStudentPage } from "./fake";\nexport default async function P() { await requireStudentPage("c"); return null; }`,
        guards,
      );
      expect(fake).not.toEqual([]);
      const aliased = checkPageSource(
        "x.tsx",
        `import { requireStudentPage as guard } from "${PAGE_GUARD_MODULE}";\nexport default async function P() { await guard("c"); return null; }`,
        guards,
      );
      expect(aliased).not.toEqual([]);
    });

    it("강좌·owner 화면 가드(ADR 0016)도 첫 await이면 통과하고, 다른 모듈에서 import했으면 위반", () => {
      const adminGuards = SCOPES[1].guards;
      const imp = `import { requireCoursePage, requireOwnerPage } from "${PAGE_GUARD_MODULE}";
import { db } from "@/lib/db";
`;
      const page = (body: string) => checkPageSource("x.tsx", `${imp}${body}`, adminGuards);
      expect(page(`export default async function P({ params }) { const { courseId } = await params; await requireCoursePage(courseId); return null; }`)).toEqual([]);
      expect(page(`export default async function P() { await requireOwnerPage(); await db.x(); return null; }`)).toEqual([]);
      expect(page(`export default async function P() { await db.x(); await requireOwnerPage(); return null; }`)).not.toEqual([]);
      const fake = checkPageSource("x.tsx", `import { requireOwnerPage } from "./fake";
export default async function P() { await requireOwnerPage(); return null; }`, adminGuards);
      expect(fake).not.toEqual([]);
    });

    it("context 함수는 requireXPage가 첫 await여야 한다", () => {
      const ok = `import { cache } from "react";\nimport { requireStudentPage } from "${PAGE_GUARD_MODULE}";\nexport const getStudentContext = cache(async (id: string) => { await requireStudentPage(id); return 1; });`;
      expect(checkContextSource("c.ts", ok, "getStudentContext", "requireStudentPage")).toEqual([]);
      const bad = `import { cache } from "react";\nimport { requireStudentPage } from "${PAGE_GUARD_MODULE}";\nexport const getStudentContext = cache(async (id: string) => { const r = await db.x(); await requireStudentPage(id); return r; });`;
      expect(checkContextSource("c.ts", bad, "getStudentContext", "requireStudentPage")).not.toEqual([]);
    });
  });
});
