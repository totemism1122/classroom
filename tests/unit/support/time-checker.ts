import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// 정적 시험용 TS 검사기(ADR 0025 7절). 시험이 보는 파일들과 실제 src/lib/time.ts만으로 작은 프로그램을 만든다.
// "@/lib/time"만 풀리고 나머지 import는 풀지 않으므로(빠르다) 심볼 추적은 time.ts의 now와 전역 Date·Intl에 한정된다.
// now()의 심볼을 따라가므로 별칭 import(`now as n`)·네임스페이스 import는 통과하고, 같은 이름의 지역 변수·다른 모듈의 now는 실패한다.

export const TIME_PATH = join(process.cwd(), "src", "lib", "time.ts");
const TIME_SOURCE = readFileSync(TIME_PATH, "utf8");
const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  types: [],
  noEmit: true,
  skipLibCheck: true,
  strict: true,
};

const libCache = new Map<string, ts.SourceFile | undefined>();
function libSource(fileName: string, languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions): ts.SourceFile | undefined {
  if (!libCache.has(fileName)) {
    const text = ts.sys.readFile(fileName);
    libCache.set(fileName, text === undefined ? undefined : ts.createSourceFile(fileName, text, languageVersion, true));
  }
  return libCache.get(fileName);
}

const kindOf = (name: string) => (name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

export type Checked = { checker: ts.TypeChecker; files: Map<string, ts.SourceFile> };

/** 파일 이름(절대 경로) → 소스. time.ts는 실제 파일을 자동으로 더한다. */
export function check(files: Record<string, string>): Checked {
  const all: Record<string, string> = { ...files, [TIME_PATH]: TIME_SOURCE };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, languageVersion) => (fileName in all ? ts.createSourceFile(fileName, all[fileName], languageVersion, true, kindOf(fileName)) : libSource(fileName, languageVersion)),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    writeFile: () => {},
    getCurrentDirectory: () => process.cwd(),
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name in all || ts.sys.fileExists(name),
    readFile: (name) => all[name] ?? ts.sys.readFile(name),
    resolveModuleNames: (names) => names.map((name) => (name === "@/lib/time" ? { resolvedFileName: TIME_PATH, extension: ts.Extension.Ts } : undefined)),
  };
  const program = ts.createProgram({ rootNames: Object.keys(all), options: OPTIONS, host });
  const map = new Map<string, ts.SourceFile>();
  for (const name of Object.keys(files)) map.set(name, program.getSourceFile(name)!);
  return { checker: program.getTypeChecker(), files: map };
}

const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) ? unwrap(e.expression) : e);

/** 인자 없는 호출 `now()`이고 그 심볼(별칭 포함)이 src/lib/time.ts의 `now` 함수 선언인가. 지역 변수·다른 모듈의 now는 아니다. */
export function isTimeNowCall(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  const call = unwrap(expr);
  if (!ts.isCallExpression(call) || call.arguments.length !== 0) return false;
  let symbol = checker.getSymbolAtLocation(call.expression);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol?.declarations?.[0];
  return !!decl && ts.isFunctionDeclaration(decl) && decl.name?.text === "now" && decl.getSourceFile().fileName === TIME_PATH;
}

const SAFE_DATE_MEMBERS = new Set(["UTC", "parse", "prototype", "name", "length"]);
const isDateConstructor = (node: ts.Node, checker: ts.TypeChecker) => {
  // (globalThis as any).Date처럼 타입이 any로 가려진 전역 Date도 잡는다.
  if (ts.isPropertyAccessExpression(node) && node.name.text === "Date" && unwrap(node.expression).getText() === "globalThis") return true;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "Date" && unwrap(node.expression).getText() === "globalThis") return true;
  const type = checker.getTypeAtLocation(node);
  return type.symbol?.name === "DateConstructor" || checker.typeToString(type) === "DateConstructor";
};
const isEmptyArg = (arg: ts.Expression) => {
  const e = unwrap(arg);
  return ts.isSpreadElement(arg) || (ts.isIdentifier(e) && e.text === "undefined") || e.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(e);
};

export type TimeViolation = { line: number; text: string; why: string };

/** 서버 "지금"을 now() 밖에서 얻는 모든 형태. 위반 위치와 이유를 돌려준다. */
export function findNowBypasses(sf: ts.SourceFile, checker: ts.TypeChecker): TimeViolation[] {
  const found: TimeViolation[] = [];
  const add = (node: ts.Node, why: string) => found.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.getText(sf).slice(0, 60), why });
  const visit = (node: ts.Node) => {
    // 전역 Date 생성자 값(별칭·globalThis·구조분해로 얻은 것 포함)의 사용: new Date(인자 하나 이상)·instanceof·Date.UTC/parse만 허용한다.
    const isValueRef = (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node);
    if (isValueRef && !ts.isTypeNode(node.parent) && !ts.isQualifiedName(node.parent) && isDateConstructor(node, checker)) {
      const parent = node.parent;
      if (ts.isNewExpression(parent) && parent.expression === node) {
        const args = parent.arguments ?? [];
        if (args.length === 0 || isEmptyArg(args[0])) add(parent, "인자 없는 new Date()");
      } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
        // instanceof Date
      } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node && SAFE_DATE_MEMBERS.has(parent.name.text)) {
        // Date.UTC·Date.parse
      } else {
        add(parent,"Date 생성자를 new Date(값) 밖에서 쓴다(Date.now·Date()·별칭·Reflect.construct 등)");
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "timeOrigin") add(node, "performance.timeOrigin");
    if (ts.isPropertyAccessExpression(node) && node.name.text === "Now" && /\bTemporal\b/.test(node.expression.getText(sf))) add(node, "Temporal.Now");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(format|formatToParts)$/.test(node.expression.name.text) && (node.arguments.length === 0 || isEmptyArg(node.arguments[0]))) {
      const receiver = node.expression.expression;
      const type = checker.getTypeAtLocation(receiver);
      if (type.symbol?.name === "DateTimeFormat" || /DateTimeFormat/.test(receiver.getText(sf))) add(node, "인자 없는 Intl.DateTimeFormat.format()은 실제 지금을 쓴다");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}
