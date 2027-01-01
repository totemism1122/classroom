import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isAdminRoute, routeFiles, urlSegments } from "./support/route-files";
import { check, isTimeNowCall } from "./support/time-checker";

// ADR 0024 2절: 학생 탭 라우트(와 같은 데이터를 직접 읽는 화면)가 시간대 검사를 연결했는지 강제한다. 엔트리 쓰기 라우트는 tests/unit/entry-write-open-static.test.ts가 따로 강제한다(이 시험은 그쪽을 다시 보지 않는다).
// 여기서 보는 것:
//  1) 학생 라우트의 모든 핸들러(와 학생 화면 page)가 아래 표에 있다. 표에 없는 새 학생 경로는 실패한다: 시간 밖에 막을지 말지 정하고 이유와 함께 표에 적어야 한다.
//  2) 시간 밖에 막는 핸들러는 가드 다음의 최상위 문장에서 올바른 판정을 부른다: 수행평가 읽기는 `closedSheetTabs(courseId, now())`(읽기 규칙이 한 곳에 있다), AI는 `isOpen(courseId, "ai", now)`.
//     한 건 읽기·AI는 `if (… 호출 …) throw …`(423), 목록·화면은 결과를 변수로 받아 목록 읽기 함수(listMyEntries·listStudentTemplates)에 넘긴다.
//  3) 수행평가 표를 읽는 함수(listMyEntries·listStudentTemplates)를 부르는 src의 모든 파일은 그 변수를 넘긴다(빈 배열 따위로 우회하지 못한다).
//  4) `courses/[courseId]/ai/` 아래의 학생 쓰기 라우트(#149의 POST ai/ask 등)는 표에 없어도 isOpen(…, "ai", …)을 요구받는다.
//  5) 교사 경로(api/admin·src/app/admin)는 isOpen·closedSheetTabs를 쓰지 않는다(채점은 마감 뒤에 한다, ADR 0022 5절).
// 한계: 호출이 가드 뒤 최상위에 있고 결과가 쓰이는지까지만 본다(막는 순서의 의미는 db 시험 tests/db/student-tab-open.test.ts와 코드 리뷰가 본다).

const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const COURSE_SEGMENT = "[courseId]";
const READERS = ["listMyEntries", "listMyAssessments", "listStudentTemplates"];

type Rule =
  | { kind: "exempt"; reason: string }
  /** 수행평가 읽기: closedSheetTabs를 부른다. throw면 `if (… 호출 …) throw`(한 건 읽기 423), list면 결과 변수를 목록 읽기 함수에 넘긴다. */
  | { kind: "sheet-read"; mode: "throw" | "list" }
  /** AI 질문: `if (!(await isOpen(courseId, "ai", now))) throw`. */
  | { kind: "ai-write" };

const ENTRY_WRITE = (note: string): Rule => ({ kind: "exempt", reason: `엔트리 쓰기: ${note} tests/unit/entry-write-open-static.test.ts가 isOpen(템플릿 mode) 호출을 강제한다` });
const READ_ALLOWED: Rule = { kind: "exempt", reason: "자료·문항 읽기는 시간 밖에도 허용(ADR 0024 2절)" };

const MY_WORK: Rule = { kind: "exempt", reason: "내려받기: 수집 함수(student-export-data)가 과제가 속한 강좌마다 closedSheetTabs로 닫힌 수행평가를 뺀다(tests/db/student-self-export.test.ts, ADR 0028 7절)" };

// 학생 API 라우트: route 디렉터리(src/app 기준) → 메서드 → 규칙
const API_RULES: Record<string, Record<string, Rule>> = {
  "api/courses/[courseId]/access": { GET: { kind: "exempt", reason: "시간 밖에도 읽는다. 화면 안내의 근거(ADR 0024 6절)" } },
  "api/courses/[courseId]/materials": { GET: READ_ALLOWED },
  "api/courses/[courseId]/my-work.xlsx": { GET: MY_WORK },
  "api/courses/[courseId]/my-work-photos.zip": { GET: MY_WORK },
  "api/courses/[courseId]/materials/[materialId]": { GET: READ_ALLOWED },
  "api/courses/[courseId]/files/[fileId]": { GET: READ_ALLOWED },
  "api/courses/[courseId]/units": { GET: READ_ALLOWED },
  "api/courses/[courseId]/units/[unitId]/problems": { GET: READ_ALLOWED },
  "api/courses/[courseId]/problems/[problemId]/answer": { GET: READ_ALLOWED },
  "api/courses/[courseId]/problems/[problemId]/images/[blobId]": { GET: READ_ALLOWED },
  "api/courses/[courseId]/ai/ask": { POST: { kind: "ai-write" } },
  "api/courses/[courseId]/ai/threads/mine": { GET: { kind: "exempt", reason: "AI 기록 읽기는 시간 밖에도 허용(ADR 0024 6절)" } },
  "api/courses/[courseId]/templates": { GET: { kind: "sheet-read", mode: "list" } },
  "api/courses/[courseId]/entries/mine": { GET: { kind: "sheet-read", mode: "list" } },
  "api/courses/[courseId]/entries/[entryId]": { PATCH: ENTRY_WRITE("PATCH") },
  "api/courses/[courseId]/entries/[entryId]/versions": { GET: { kind: "sheet-read", mode: "throw" } },
  "api/courses/[courseId]/entries/[entryId]/versions/[versionId]": { GET: { kind: "sheet-read", mode: "throw" } },
  "api/courses/[courseId]/entries/[entryId]/versions/[versionId]/restore": { POST: ENTRY_WRITE("되돌리기") },
  "api/courses/[courseId]/entries/[entryId]/submit": { POST: ENTRY_WRITE("제출") },
  "api/courses/[courseId]/entries/[entryId]/attachments": { POST: ENTRY_WRITE("업로드") },
  "api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]": { GET: { kind: "sheet-read", mode: "throw" }, DELETE: ENTRY_WRITE("삭제") },
  "api/courses/[courseId]/templates/[templateId]/entry": { POST: ENTRY_WRITE("첫 저장") },
  "api/courses/[courseId]/templates/[templateId]/entry/attachments": { POST: ENTRY_WRITE("첫 업로드") },
};

// 학생 화면 page: src/app 기준 경로 → 규칙(page 하나가 한 개의 default export)
const PAGE_RULES: Record<string, Rule> = {
  "(student)/courses/[courseId]/page": { kind: "sheet-read", mode: "list" }, // 「지금 할 것」(ADR 0040 5절)
  "(student)/courses/[courseId]/materials/page": { kind: "exempt", reason: "자료 읽기는 시간 밖에도 허용" },
  "(student)/courses/[courseId]/materials/[materialId]/page": { kind: "exempt", reason: "자료 읽기는 시간 밖에도 허용" },
  "(student)/courses/[courseId]/problems/page": { kind: "exempt", reason: "문항 읽기는 시간 밖에도 허용. 화면 안의 AI 질문 창은 API(POST ai/ask)가 isOpen 423으로 막고, AI 기록 읽기(GET ai/threads/mine)는 시간 밖에도 허용" },
  "(student)/courses/[courseId]/[mode]/page": { kind: "sheet-read", mode: "list" },
  "(student)/courses/[courseId]/[mode]/[templateId]/page": { kind: "sheet-read", mode: "list" },
  "(student)/login/page": { kind: "exempt", reason: "세션 이전 화면(ADR 0010)" },
};

const parse = (source: string) => ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
// 시각 인자는 TS 검사기로 심볼을 따라가 src/lib/time.ts의 now()인지 확인한다(ADR 0025 7절): 별칭 import는 통과, 지역 변수·다른 모듈의 now·new Date()·고정 시각은 실패.
const checkers = new WeakMap<ts.SourceFile, ts.TypeChecker>();
function parseChecked(source: string, fileName: string): ts.SourceFile {
  const name = join(process.cwd(), "virtual", fileName);
  const { checker, files } = check({ [name]: source });
  const sf = files.get(name)!;
  checkers.set(sf, checker);
  return sf;
}
const isNowArg = (arg: ts.Expression, sf: ts.SourceFile) => isTimeNowCall(arg, checkers.get(sf)!);
const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);
const hasMod = (node: ts.Node, kind: ts.SyntaxKind) => !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === kind);

/** `export const GET = apiRoute(async (…) => { … })`의 본문. 다른 모양이면 null. */
function routeHandlers(sf: ts.SourceFile): Map<string, ts.Block | null> {
  const found = new Map<string, ts.Block | null>();
  for (const stmt of sf.statements) {
    if (!hasMod(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]+$/.test(stmt.name.text)) found.set(stmt.name.text, null); // function 선언은 인식하지 못한다
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !/^[A-Z]+$/.test(decl.name.text)) continue;
      const init = decl.initializer;
      const fn = init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "apiRoute" ? init.arguments[0] : undefined;
      found.set(decl.name.text, fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.body && ts.isBlock(fn.body) ? fn.body : null);
    }
  }
  return found;
}

/** `export default async function X() { … }`의 본문. */
function pageBody(sf: ts.SourceFile): ts.Block | null {
  const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && hasMod(s, ts.SyntaxKind.DefaultKeyword));
  return fn?.body ?? null;
}

/** 문장 안에서 무조건 실행되는 `await name(…)` 호출들. 함수 안·if의 분기·삼항의 분기·&&·||의 오른쪽은 들어가지 않는다(분기 속에 숨긴 호출을 인정하지 않는다). */
function unconditionalCalls(node: ts.Node, name: string, out: { call: ts.CallExpression; awaited: ts.AwaitExpression }[] = []) {
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isIfStatement(n)) return visit(n.expression);
    if (ts.isConditionalExpression(n)) return visit(n.condition);
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return visit(n.left);
    if (ts.isAwaitExpression(n)) {
      const call = unwrap(n.expression);
      if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === name) out.push({ call, awaited: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

const endsWithThrow = (s: ts.Statement): boolean => ts.isThrowStatement(s) || (ts.isBlock(s) && s.statements.length > 0 && ts.isThrowStatement(s.statements[s.statements.length - 1]));
/** 이 문장에서 핸들러를 빠져나가는 return이 있는가(안쪽 함수의 return은 제외). */
const hasReturn = (node: ts.Node): boolean => ts.isReturnStatement(node) || (!ts.isFunctionLike(node) && (ts.forEachChild(node, (c) => (hasReturn(c) ? true : undefined)) ?? false));
const importsFrom = (sf: ts.SourceFile, module: string, name: string) =>
  sf.statements.some(
    (s) =>
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      s.moduleSpecifier.text === module &&
      !s.importClause?.isTypeOnly &&
      !!s.importClause?.namedBindings &&
      ts.isNamedImports(s.importClause.namedBindings) &&
      s.importClause.namedBindings.elements.some((el) => !el.isTypeOnly && !el.propertyName && el.name.text === name),
  );

/** 가드 호출이 있는 첫 문장의 위치와, courseId를 가리키는 식들(구조분해한 `courseId`와 가드에 넘긴 인자 그대로). */
function guardInfo(body: ts.Block, guardName: RegExp): { index: number; courseTexts: Set<string> } | null {
  for (let i = 0; i < body.statements.length; i++) {
    let arg: string | undefined;
    const visit = (n: ts.Node) => {
      if (arg === undefined && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && guardName.test(n.expression.text)) arg = n.arguments[0]?.getText() ?? "";
      ts.forEachChild(n, visit);
    };
    visit(body.statements[i]);
    if (arg !== undefined) return { index: i, courseTexts: new Set(["courseId", arg]) };
  }
  return null;
}

/** `maxGuardIndex`: 가드가 있어야 하는 가장 늦은 문장 위치(API는 첫 문장, 화면은 params 구조분해 뒤라 조금 늦어도 된다). */
function checkBody(body: ts.Block, sf: ts.SourceFile, rule: Rule, guard: RegExp, maxGuardIndex: number, label: string): string[] {
  if (rule.kind === "exempt") return [];
  const g = guardInfo(body, guard);
  if (!g || g.index > maxGuardIndex) return [`${label}: 본문 앞쪽(${maxGuardIndex + 1}번째 문장까지)에 가드(${guard.source})가 없음`];
  const fn = rule.kind === "ai-write" ? "isOpen" : "closedSheetTabs";
  if (!importsFrom(sf, rule.kind === "ai-write" ? "@/modules/access" : "@/modules/sheets/closed-tabs", fn)) return [`${label}: ${fn}이 지정 모듈에서 import되지 않음`];
  const need = rule.kind === "ai-write" ? "throw" : rule.mode;
  const after = body.statements.slice(g.index + 1);
  const okArgs = (call: ts.CallExpression) =>
    rule.kind === "ai-write"
      ? call.arguments.length === 3 && g.courseTexts.has(call.arguments[0].getText()) && ts.isStringLiteral(call.arguments[1]) && call.arguments[1].text === "ai" && isNowArg(call.arguments[2], sf)
      : call.arguments.length === 2 && g.courseTexts.has(call.arguments[0].getText()) && isNowArg(call.arguments[1], sf);
  for (const stmt of after) {
    const hits = unconditionalCalls(stmt, fn).filter((h) => okArgs(h.call));
    if (need === "throw") {
      if (ts.isIfStatement(stmt) && unconditionalCalls(stmt.expression, fn).some((h) => okArgs(h.call)) && endsWithThrow(stmt.thenStatement) && !hasReturn(stmt.thenStatement) && !stmt.elseStatement) return [];
    } else if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.initializer && hits.some((h) => unwrap(d.initializer!) === h.awaited))) {
      return []; // list: 결과를 변수로 받는다(버리는 호출은 인정하지 않는다)
    }
    // 판정 앞의 어느 깊이의 return이든 시간 밖 검사를 건너뛸 수 있다: 거기서 멈춘다(#144).
    if (hasReturn(stmt)) break;
  }
  return [`${label}: 가드 뒤 최상위에 ${need === "throw" ? `'if (…await ${fn}(…)…) throw …'` : `'const x = await ${fn}(courseId, now())'`}가 없음 (${rule.kind === "ai-write" ? 'tab "ai"' : "수행평가 읽기"})`];
}

/** 목록 읽기 함수를 부르는 곳의 마지막 인자는 closedSheetTabs의 결과를 받은 변수여야 한다. 반환은 위반 목록. */
function checkReaderCalls(sf: ts.SourceFile, label: string): string[] {
  const results = new Set<string>();
  const bound = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const e = unwrap(n.initializer);
      if (ts.isAwaitExpression(e)) {
        const call = unwrap(e.expression);
        if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === "closedSheetTabs") results.add(n.name.text);
      }
    }
    ts.forEachChild(n, bound);
  };
  bound(sf);
  const violations: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && READERS.includes(n.expression.text)) {
      const last = n.arguments[n.arguments.length - 1];
      if (!last || !ts.isIdentifier(last) || !results.has(last.text)) violations.push(`${label}: ${n.expression.text}의 마지막 인자가 closedSheetTabs 결과 변수가 아님`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return violations;
}

const STUDENT_API_GUARD = /^requireStudent$/;
const STUDENT_PAGE_GUARD = /^(requireStudentPage|getStudentContext)$/;

/** 학생 API route 파일의 위반. route는 src/app 기준 디렉터리. */
function checkApiRoute(source: string, route: string): string[] {
  const sf = parseChecked(source, "route.ts");
  const handlers = routeHandlers(sf);
  const rules = API_RULES[route] ?? {};
  const violations: string[] = [];
  const underAi = urlSegments(route).includes("ai");
  for (const [method, body] of handlers) {
    const label = `${route} ${method}`;
    let rule: Rule | undefined = rules[method];
    if (!rule && underAi) rule = WRITE_METHODS.has(method) ? { kind: "ai-write" } : { kind: "exempt", reason: "AI 기록 읽기는 시간 밖에도 허용(ADR 0024 6절)" };
    if (!rule) {
      violations.push(`${label}: 시간 밖 규칙이 정해지지 않음. API_RULES에 규칙(막을지·이유)을 적을 것`);
      continue;
    }
    if (rule.kind === "exempt") continue;
    if (!body) {
      violations.push(`${label}: export const ${method} = apiRoute(함수 본문) 모양이 아니라 확인할 수 없음`);
      continue;
    }
    violations.push(...checkBody(body, sf, rule, STUDENT_API_GUARD, 0, label));
  }
  for (const method of Object.keys(rules)) if (!handlers.has(method)) violations.push(`${route} ${method}: 표에 있는 핸들러가 파일에 없음(표를 고칠 것)`);
  return [...violations, ...checkReaderCalls(sf, route)];
}

/** 학생 화면 page 파일의 위반. page는 src/app 기준 경로(확장자 없음). */
function checkPage(source: string, page: string): string[] {
  const sf = parseChecked(source, "page.tsx");
  const rule = PAGE_RULES[page];
  if (!rule) return [`${page}: 시간 밖 규칙이 정해지지 않음. PAGE_RULES에 규칙을 적을 것`];
  const violations = rule.kind === "exempt" ? [] : (() => {
    const body = pageBody(sf);
    return body ? checkBody(body, sf, rule, STUDENT_PAGE_GUARD, 1, page) : [`${page}: export default function 모양이 아니라 확인할 수 없음`];
  })();
  return [...violations, ...checkReaderCalls(sf, page)];
}

const identifierUsed = (sf: ts.SourceFile, names: string[]) => {
  const visit = (n: ts.Node): boolean => (ts.isIdentifier(n) && names.includes(n.text)) || (ts.forEachChild(n, (c) => (visit(c) ? true : undefined)) ?? false);
  return visit(sf);
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------

const imports = `import { apiRoute, HttpError } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { isOpen } from "@/modules/access";
import { now } from "@/lib/time";
import { listMyEntries } from "@/modules/sheets/entries";`;
const route = (method: string, body: string, head = imports) => `${head}\nexport const ${method} = apiRoute(async (_req: Request, { params }: Ctx) => {\n  ${body}\n});`;
const LIST = "api/courses/[courseId]/entries/mine";
const ITEM = "api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]";
const LIST_OK = `const { courseId, studentId } = await requireStudent((await params).courseId);\n  const closedTabs = await closedSheetTabs(courseId, now());\n  return Response.json({ entries: await listMyEntries(studentId, courseId, closedTabs), closedTabs });`;
const ITEM_OK = `const { courseId } = await requireStudent((await params).courseId);\n  if ((await closedSheetTabs(courseId, now())).includes("assessment")) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;
const AI = "api/courses/[courseId]/ai/ask";
const AI_OK = `const { courseId } = await requireStudent((await params).courseId);\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;

// 고정 예제는 핸들러 하나짜리 파일이라 "표의 다른 핸들러가 파일에 없음"은 제외하고 본다(그 검사는 아래 별도 예제와 실제 파일 시험이 한다).
const checkOne = (source: string, route: string) => checkApiRoute(source, route).filter((v) => !v.includes("표에 있는 핸들러가 파일에 없음"));

describe("학생 API 라우트 검사 (고정 예제)", () => {
  it("목록: 가드 뒤에서 결과를 변수로 받아 읽기 함수에 넘기면 통과", () => {
    expect(checkOne(route("GET", LIST_OK), LIST)).toEqual([]);
  });

  it("목록: 호출이 없거나, import만 있거나, 결과를 버리면 실패", () => {
    const none = `const { courseId, studentId } = await requireStudent((await params).courseId);\n  return Response.json({ entries: await listMyEntries(studentId, courseId, []) });`;
    const discarded = `const { courseId, studentId } = await requireStudent((await params).courseId);\n  await closedSheetTabs(courseId, now());\n  return Response.json({ entries: await listMyEntries(studentId, courseId, []) });`;
    for (const body of [none, discarded]) expect(checkOne(route("GET", body), LIST), body).not.toEqual([]);
  });

  it("목록: 읽기 함수에 closedSheetTabs 결과가 아닌 값(빈 배열·다른 변수)을 넘기면 실패", () => {
    for (const arg of ["[]", "other", "closedTabs.slice(1)"]) {
      expect(checkOne(route("GET", LIST_OK.replace("listMyEntries(studentId, courseId, closedTabs)", `listMyEntries(studentId, courseId, ${arg})`)), LIST), arg).not.toEqual([]);
    }
  });

  it("목록: 가드보다 앞이거나 틀린 courseId·인자 수·분기 속 호출은 실패", () => {
    const before = `const closedTabs = await closedSheetTabs((await params).courseId, now());\n  const { courseId, studentId } = await requireStudent((await params).courseId);\n  return Response.json({ entries: await listMyEntries(studentId, courseId, closedTabs) });`;
    const otherCourse = LIST_OK.replace("closedSheetTabs(courseId,", 'closedSheetTabs("x",');
    const noNow = LIST_OK.replace("closedSheetTabs(courseId, now())", "closedSheetTabs(courseId)");
    const branch = `const { courseId, studentId } = await requireStudent((await params).courseId);\n  const closedTabs = studentId ? await closedSheetTabs(courseId, now()) : [];\n  return Response.json({ entries: await listMyEntries(studentId, courseId, closedTabs) });`;
    for (const body of [before, otherCourse, noNow, branch]) expect(checkOne(route("GET", body), LIST), body).not.toEqual([]);
  });

  it("판정 앞의 최상위 return(조건 분기 속 포함)은 우회로 보고 실패한다 (#144)", () => {
    const early = `const { courseId } = await requireStudent((await params).courseId);\n  return Response.json({});\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");`;
    const earlyIf = `const { courseId } = await requireStudent((await params).courseId);\n  if (courseId === "x") { return Response.json({}); }\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;
    const elseReturn = `const { courseId } = await requireStudent((await params).courseId);\n  if (courseId === "x") { log(); } else return Response.json({});\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;
    const nested = `const { courseId } = await requireStudent((await params).courseId);\n  if (courseId) { if (courseId === "x") return Response.json({}); }\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;
    const inTry = `const { courseId } = await requireStudent((await params).courseId);\n  try { return Response.json({}); } finally { log(); }\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({});`;
    const inCallback = `const { courseId } = await requireStudent((await params).courseId);\n  const ids = [courseId].map((id) => { return id; });\n  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "x", "closed");\n  return Response.json({ ids });`;
    expect(checkOne(route("POST", inCallback), AI), "함수 안의 return은 상관없다").toEqual([]);
    for (const body of [early, earlyIf, elseReturn, nested, inTry]) expect(checkOne(route("POST", body), AI), body).not.toEqual([]);
    expect(checkOne(route("POST", AI_OK), AI)).toEqual([]);
  });

  it("시각 인자는 time.ts의 now()만 인정한다: new Date()·고정 시각·변수·지역 now·다른 모듈의 now는 실패, 별칭 import는 통과 (ADR 0025 7절)", () => {
    const withArg = (arg: string, head = imports) => route("GET", LIST_OK.replace("closedSheetTabs(courseId, now())", `closedSheetTabs(courseId, ${arg})`), head);
    for (const arg of ["new Date()", "new Date(0)", "at", "Date.now()", "new Date(Date.now())"]) expect(checkOne(withArg(arg), LIST), arg).not.toEqual([]);
    const shadow = route("GET", `const now = () => new Date(0);\n  ${LIST_OK}`);
    expect(checkOne(shadow, LIST), "지역 now").not.toEqual([]);
    const other = imports.replace('import { now } from "@/lib/time";', 'import { now } from "@/lib/other";');
    expect(checkOne(route("GET", LIST_OK, other), LIST), "다른 모듈의 now").not.toEqual([]);
    const aliased = imports.replace('import { now } from "@/lib/time";', 'import { now as serverNow } from "@/lib/time";');
    expect(checkOne(route("GET", LIST_OK.replace("now()", "serverNow()"), aliased), LIST), "별칭 import").toEqual([]);
    expect(checkOne(route("POST", AI_OK), AI), "AI now()").toEqual([]);
    expect(checkOne(route("POST", AI_OK.replace('"ai", now()', '"ai", new Date()')), AI), "AI 시각 인자").not.toEqual([]);
  });

  it("지정 모듈이 아닌 곳·별칭의 closedSheetTabs는 인정하지 않는다", () => {
    const head = imports.replace('import { closedSheetTabs } from "@/modules/sheets/closed-tabs";', 'import { closedSheetTabs } from "@/lib/other";');
    expect(checkOne(route("GET", LIST_OK, head), LIST)).not.toEqual([]);
  });

  it("한 건 읽기: if (… 호출 …) throw면 통과, throw가 없거나 그 앞에서 return하면 실패", () => {
    expect(checkOne(route("GET", ITEM_OK), ITEM)).toEqual([]);
    const noThrow = ITEM_OK.replace('throw new HttpError(423, "x", "closed");', "return Response.json({});");
    const afterWork = `const { courseId } = await requireStudent((await params).courseId);\n  if (courseId) { if ((await closedSheetTabs(courseId, now())).length) throw new HttpError(423, "x", "closed"); }\n  return Response.json({});`;
    const notIf = `const { courseId } = await requireStudent((await params).courseId);\n  const closed = (await closedSheetTabs(courseId, now())).length;\n  return Response.json({ closed });`;
    for (const body of [noThrow, afterWork, notIf]) expect(checkOne(route("GET", body), ITEM), body).not.toEqual([]);
  });

  it("닫힘 분기 안에 return이 있으면 throw로 끝나도 실패한다", () => {
    const bypass = AI_OK.replace('throw new HttpError(423, "x", "closed");', '{ if (courseId === "x") return Response.json({}); throw new HttpError(423, "x", "closed"); }');
    expect(checkOne(route("POST", bypass), AI)).not.toEqual([]);
  });

  it("표에 없는 학생 라우트·핸들러는 실패한다 (새 경로는 규칙을 정해야 한다)", () => {
    const body = `await requireStudent((await params).courseId);\n  return Response.json({});`;
    expect(checkOne(route("GET", body), "api/courses/[courseId]/brand-new")).toEqual([expect.stringContaining("규칙이 정해지지 않음")]);
    expect(checkOne(route("POST", body), LIST)).toEqual([expect.stringContaining("규칙이 정해지지 않음")]); // entries/mine에 POST를 더하면
    expect(checkOne(route("GET", "return Response.json({});"), "api/courses/[courseId]/materials")).toEqual([]); // 표에 있는 면제는 통과
  });

  it("표에 있는 핸들러가 파일에서 사라지면 실패한다 (표가 낡지 않게)", () => {
    expect(checkApiRoute(`export const POST = apiRoute(async () => Response.json({}));`, "api/courses/[courseId]/materials")).toEqual([expect.stringContaining("규칙이 정해지지 않음"), expect.stringContaining("GET: 표에 있는 핸들러가 파일에 없음")]);
  });

  it("함수 선언 핸들러처럼 확인할 수 없는 모양은 실패한다", () => {
    expect(checkApiRoute(`export async function GET() { return Response.json({}); }`, LIST)).toEqual([expect.stringContaining("apiRoute(함수 본문) 모양이 아니라")]);
  });
});

describe("AI 학생 쓰기 라우트 (#149가 만든다, 표에 없어도 규칙이 걸린다)", () => {
  it("POST ai/ask: if (!(await isOpen(courseId, \"ai\", now))) throw면 통과", () => {
    expect(checkApiRoute(route("POST", AI_OK), AI)).toEqual([]);
  });

  it("호출이 없거나, 다른 탭 이름이거나, 조건 없이 버리면 실패", () => {
    const none = `await requireStudent((await params).courseId);\n  return Response.json({});`;
    const wrongTab = AI_OK.replace('"ai"', '"materials"');
    const discarded = `const { courseId } = await requireStudent((await params).courseId);\n  await isOpen(courseId, "ai", now());\n  return Response.json({});`;
    for (const body of [none, wrongTab, discarded]) expect(checkApiRoute(route("POST", body), AI), body).not.toEqual([]);
  });

  it("ai 아래의 다른 쓰기(PATCH·DELETE)도 같은 규칙, GET은 시간 밖에도 읽는다", () => {
    const get = `await requireStudent((await params).courseId);\n  return Response.json({});`;
    expect(checkApiRoute(route("GET", get), "api/courses/[courseId]/ai/threads/mine")).toEqual([]);
    expect(checkApiRoute(route("DELETE", get), "api/courses/[courseId]/ai/threads/[threadId]")).not.toEqual([]);
  });
});

describe("학생 화면 page 검사 (고정 예제)", () => {
  const PAGE = "(student)/courses/[courseId]/[mode]/page";
  const pageSource = (body: string, head = `import { requireStudentPage } from "@/modules/auth/page-guards";\nimport { now } from "@/lib/time";\nimport { closedSheetTabs } from "@/modules/sheets/closed-tabs";\nimport { listMyEntries } from "@/modules/sheets/entries";`) =>
    `${head}\nexport default async function Page({ params }: Ctx) {\n  ${body}\n}`;
  const OK = `const { courseId } = await params;\n  const { studentId } = await requireStudentPage(courseId);\n  const closedTabs = await closedSheetTabs(courseId, now());\n  const items = await listMyEntries(studentId, courseId, closedTabs);\n  return <p>{items.length}</p>;`;

  it("가드 뒤에서 결과 변수를 읽기 함수에 넘기면 통과", () => {
    expect(checkPage(pageSource(OK), PAGE)).toEqual([]);
  });

  it("호출이 빠지거나 빈 배열로 우회하면 실패 (화면 직접 조회로 읽기 차단이 새지 않게)", () => {
    const missing = `const { courseId } = await params;\n  const { studentId } = await requireStudentPage(courseId);\n  const items = await listMyEntries(studentId, courseId, []);\n  return <p>{items.length}</p>;`;
    const noCall = OK.replace("  const closedTabs = await closedSheetTabs(courseId, now());\n", "").replace(", closedTabs)", ", [])");
    const beforeGuard = `const { courseId } = await params;\n  const closedTabs = await closedSheetTabs(courseId, now());\n  const { studentId } = await requireStudentPage(courseId);\n  const x = 1;\n  const y = 2;\n  return <p>{String(await listMyEntries(studentId, courseId, closedTabs))}</p>;`;
    for (const body of [missing, noCall, beforeGuard]) expect(checkPage(pageSource(body), PAGE), body).not.toEqual([]);
  });

  it("표에 없는 page는 실패하고, 면제 page는 통과한다", () => {
    expect(checkPage(pageSource(OK), "(student)/courses/[courseId]/brand-new/page")).toEqual([expect.stringContaining("규칙이 정해지지 않음")]);
    expect(checkPage(`export default async function Page() { return null; }`, "(student)/courses/[courseId]/problems/page")).toEqual([]);
  });

  it("면제 page도 목록 읽기 함수를 부르면 closedSheetTabs 결과를 넘겨야 한다", () => {
    const src = `import { listMyEntries } from "@/modules/sheets/entries";\nexport default async function Page() { return <p>{String(await listMyEntries("s", "c", []))}</p>; }`;
    expect(checkPage(src, "(student)/courses/[courseId]/page")).not.toEqual([]);
  });
});

describe("실제 파일 (src)", () => {
  const appDir = join(process.cwd(), "src", "app");
  const srcDir = join(process.cwd(), "src");
  const files = routeFiles(appDir).map((file) => ({ file, route: relative(appDir, file).split(sep).slice(0, -1).join("/") }));
  const studentRoutes = files.filter((f) => !isAdminRoute(f.route) && urlSegments(f.route).includes(COURSE_SEGMENT));
  const pageFiles = sourceFiles(join(appDir, "(student)")).filter((p) => /\/page\.tsx$/.test(p)).map((file) => ({ file, page: relative(appDir, file).replace(/\.tsx$/, "").split(sep).join("/") }));

  it("학생 라우트는 모두 시간 밖 규칙을 지킨다 (표에 있고, 막는 것은 호출이 연결됨)", () => {
    expect(studentRoutes.length).toBeGreaterThan(10);
    expect(studentRoutes.flatMap((f) => checkApiRoute(readFileSync(f.file, "utf8"), f.route))).toEqual([]);
  });

  it("학생 화면 page는 모두 시간 밖 규칙을 지킨다", () => {
    expect(pageFiles.length).toBeGreaterThanOrEqual(7);
    expect(pageFiles.flatMap((f) => checkPage(readFileSync(f.file, "utf8"), f.page))).toEqual([]);
  });

  it("표의 경로가 모두 실제로 있다 (낡은 항목이 남지 않는다)", () => {
    const routes = new Set(studentRoutes.map((f) => f.route));
    const pages = new Set(pageFiles.map((f) => f.page));
    expect(Object.keys(API_RULES).filter((r) => !routes.has(r))).toEqual([]);
    expect(Object.keys(PAGE_RULES).filter((p) => !pages.has(p))).toEqual([]);
  });

  it("수행평가를 읽는 실제 5곳에서 호출을 지우면 위반으로 잡힌다 (규칙이 실제 파일에 걸려 있다)", () => {
    const targets = [
      ...["api/courses/[courseId]/templates", LIST, ITEM].map((r) => ({ label: r, file: join(appDir, r, "route.ts"), check: (s: string) => checkApiRoute(s, r) })),
      ...["(student)/courses/[courseId]/[mode]/page", "(student)/courses/[courseId]/[mode]/[templateId]/page"].map((p) => ({ label: p, file: join(appDir, `${p}.tsx`), check: (s: string) => checkPage(s, p) })),
    ];
    for (const t of targets) {
      const source = readFileSync(t.file, "utf8");
      expect(t.check(source), t.label).toEqual([]);
      expect(source, t.label).toContain("await closedSheetTabs(courseId, now())");
      expect(t.check(source.replace("await closedSheetTabs(courseId, now())", "[]")), `${t.label} 호출 없음`).not.toEqual([]);
    }
  });

  it("목록 읽기 함수(listMyEntries·listStudentTemplates)를 부르는 src 파일은 모두 closedSheetTabs 결과를 넘긴다 (정의한 모듈은 제외)", () => {
    const callers = sourceFiles(srcDir)
      .map((path) => ({ path: relative(process.cwd(), path), text: readFileSync(path, "utf8") }))
      .filter((f) => !f.path.startsWith(join("src", "modules", "sheets") + sep) && READERS.some((name) => f.text.includes(`${name}(`)));
    expect(callers.map((f) => f.path).length).toBeGreaterThanOrEqual(4);
    expect(callers.flatMap((f) => checkReaderCalls(parse(f.text), f.path))).toEqual([]);
  });

  it("교사 경로(api/admin·src/app/admin)는 isOpen·closedSheetTabs를 쓰지 않는다 (채점은 마감 뒤에 한다)", () => {
    const teacherFiles = sourceFiles(appDir).filter((p) => {
      const rel = relative(appDir, p).split(sep).slice(0, -1).join("/");
      return isAdminRoute(rel) || rel.split("/")[0] === "admin";
    });
    expect(teacherFiles.length).toBeGreaterThan(30);
    const offenders = teacherFiles.filter((p) => identifierUsed(parse(readFileSync(p, "utf8")), ["isOpen", "closedSheetTabs"])).map((p) => relative(process.cwd(), p));
    expect(offenders).toEqual([]);
  });
});
