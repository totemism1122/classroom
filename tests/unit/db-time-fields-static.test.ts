import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ADR 0025 2절: DB가 실제 시각으로 채우는 시각 열(@default(now())·@updatedAt)을 전부 분류한다.
//  - explicit: 서버 now()와 비교되는 열. 앱이 `now()`에서 온 값을 명시해서 쓴다(DB 기본값에 맡기면 시험 시계 아래에서 비교가 어긋난다).
//  - real: 실제 시각이어도 되는 열(표시·정렬·감사·청소용이며 서버 now()와 비교되지 않는다). 사유를 적는다.
// 분류되지 않은 새 필드가 생기면 실패한다. src의 raw SQL 안 now()·CURRENT_* 도 허용 목록 밖이면 실패한다.

type Kind = { kind: "explicit" | "real"; reason: string };
const explicit = (reason: string): Kind => ({ kind: "explicit", reason });
const real = (reason: string): Kind => ({ kind: "real", reason });

const FIELDS: Record<string, Kind> = {
  "Teacher.passwordChangedAt": real("비밀번호 세대 표지(HMAC 입력)로 같은 값인지만 본다. now()와 비교하지 않는다. 바꿀 때는 앱이 at을 쓴다"),
  "Session.lastSeenAt": explicit("session.ts: lastSeenAt 갱신 간격을 at과 비교한다. create·update 모두 at을 쓴다"),
  "Notification.createdAt": real("교사 알림 목록 정렬·표시용(ADR 0023). now()와 비교하지 않는다"),
  "AuditLog.createdAt": real("감사 기록은 실제 시각이어야 한다(ADR 0023). 열람은 사용자가 준 기간으로만 거른다"),
  "Material.createdAt": real("자료 목록 표시용"),
  "Material.updatedAt": real("자료 목록 표시용"),
  "FileBlob.createdAt": real("고아 파일 청소는 worker(실제 시각)가 mtime·createdAt으로 한다. worker는 시험 시계 대상이 아니다(ADR 0025 6절)"),
  "ProblemView.openedAt": explicit("views.ts: 열람 병합 창을 at 기준으로 계산해 openedAt을 명시한다"),
  "SheetTemplate.createdAt": real("템플릿 목록 표시용"),
  "SheetTemplate.updatedAt": real("템플릿 목록 표시용"),
  "SheetEntry.createdAt": explicit("엔트리 생성 때 at을 명시한다(entries.ts·teacher-entries.ts·attachments.ts)"),
  "SheetEntry.updatedAt": explicit("엔트리 쓰기마다 updatedAt: at을 명시한다(entries.ts·teacher-writes.ts)"),
  "SheetEntryVersion.createdAt": real("버전 기록은 감사 성격이라 실제 시각. now()와 비교하지 않는다"),
  "EntryAttachment.createdAt": explicit("attachments.ts: 보류 첨부의 PENDING_STALE_MS를 at과 비교한다. createdAt: at을 명시한다"),
  "CellNote.createdAt": explicit("cell-notes.ts: createdAt: at을 명시한다"),
  "CellNote.updatedAt": explicit("cell-notes.ts: updatedAt: at을 명시한다"),
  "ManualOpen.createdAt": explicit("settings.ts: 수동 열기 생성 때 createdAt: now를 명시한다"),
  "AiSettings.createdAt": real("강좌 AI 설정 표시용"),
  "AiSettings.updatedAt": real("강좌 AI 설정 표시용"),
  "AiGlobal.updatedAt": real("raw SQL의 updated_at = now()와 같은 의미의 표시용. 예산 판정은 budget_*_month 열이 한다"),
  "AiThread.createdAt": explicit("ai/service.ts: createdAt: startedAt을 명시한다"),
  "AiMessage.createdAt": explicit("ai/service.ts: createdAt: startedAt을 명시한다. limits.ts가 오늘 0시와 비교해 일일 한도를 센다"),
  "AiUsageDaily.updatedAt": real("raw SQL updated_at = now(): 표시용. 일별 합계는 on_date 열이 한다"),
};

// raw SQL의 실제 시각 사용 허용 목록: 파일 → 개수와 사유
const RAW_NOW_ALLOWED: Record<string, { count: number; reason: string }> = {
  "worker/src/maintenance.ts": { count: 1, reason: "worker의 고아 파일 청소(file_blobs.created_at이 24시간 지남). worker는 실제 시각을 쓰고 시험 시계 대상이 아니다(ADR 0025 6절)" },
  "src/modules/ai/budget.ts": { count: 4, reason: "ai_usage_daily·ai_global의 updated_at(표시용) 갱신뿐이다. 날짜 판정은 앱이 now()로 계산해 넘긴다" },
};

const root = process.cwd();
const SCHEMA = readFileSync(join(root, "prisma", "schema.prisma"), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** schema.prisma에서 @default(now())·@updatedAt이 붙은 필드를 `Model.field`로 모은다. */
function dbClockFields(schema: string): string[] {
  const found: string[] = [];
  let model = "";
  for (const line of schema.split("\n")) {
    const m = /^model\s+(\w+)\s*\{/.exec(line);
    if (m) model = m[1];
    else if (/^\}/.test(line)) model = "";
    const f = /^\s+(\w+)\s+DateTime\??\s.*(@default\(now\(\)\)|@updatedAt)/.exec(line);
    if (model && f) found.push(`${model}.${f[1]}`);
  }
  return found;
}

const RAW_CALLS = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);
const SQL_CLOCK = /\b(now\(\)|current_timestamp|current_date|current_time|localtimestamp|localtime|clock_timestamp\(\)|statement_timestamp\(\)|transaction_timestamp\(\)|timeofday\(\))/gi;

/** raw 쿼리(태그드 템플릿·Unsafe 호출)의 고정 문자열 부분에서 DB 시계 사용 횟수를 센다. */
function rawClockUses(source: string): number {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let count = 0;
  const countIn = (text: string) => (text.match(SQL_CLOCK) ?? []).length;
  const literalText = (node: ts.Node): string => {
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => s.literal.text).join("\n");
    return "";
  };
  const calleeName = (e: ts.Expression) => (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : "");
  const visit = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node) && RAW_CALLS.has(calleeName(node.tag))) count += countIn(literalText(node.template));
    else if (ts.isCallExpression(node) && RAW_CALLS.has(calleeName(node.expression)) && node.arguments[0]) count += countIn(literalText(node.arguments[0]));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

const WRITE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "upsert"]);
const WRITE_ARGS = new Set(["data", "create", "update"]);

/** `<아무거나>.<model>.<쓰기 메서드>({ data|create|update: ... })` 안에서 field를 undefined가 아닌 값으로 명시해 쓰는가. select·orderBy·where의 같은 이름은 세지 않는다. */
function writesExplicit(source: string, model: string, field: string): boolean {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const delegate = model[0].toLowerCase() + model.slice(1);
  const isFieldWrite = (node: ts.Node): boolean =>
    (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === field && !(ts.isIdentifier(node.initializer) && node.initializer.text === "undefined")) ||
    (ts.isShorthandPropertyAssignment(node) && node.name.text === field);
  const contains = (node: ts.Node): boolean => isFieldWrite(node) || ts.forEachChild(node, (child) => (contains(child) ? true : undefined)) === true;
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
      const receiver = node.expression.expression;
      const arg = node.arguments[0];
      if (ts.isPropertyAccessExpression(receiver) && receiver.name.text === delegate && arg && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && WRITE_ARGS.has(prop.name.text) && contains(prop.initializer)) found = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("DB가 실제 시각으로 채우는 시각 열은 전부 분류돼 있다 (ADR 0025 2절)", () => {
  const fields = dbClockFields(SCHEMA);

  it("schema.prisma의 @default(now())·@updatedAt 필드가 분류표와 정확히 같다", () => {
    expect(fields.length).toBeGreaterThan(15);
    expect([...fields].sort()).toEqual(Object.keys(FIELDS).sort());
  });

  it("explicit로 분류한 열은 create·update·upsert·createMany의 data 안에서 명시해 쓴다", () => {
    const texts = [...sourceFiles(join(root, "src", "modules")), ...sourceFiles(join(root, "src", "app"))].map((p) => readFileSync(p, "utf8"));
    const missing = Object.entries(FIELDS)
      .filter(([, kind]) => kind.kind === "explicit")
      .map(([key]) => key)
      .filter((key) => {
        const [model, field] = key.split(".");
        return !texts.some((text) => writesExplicit(text, model, field));
      });
    expect(missing).toEqual([]);
  });

  it("검사는 쓰기 data 안의 명시만 인정한다(select·orderBy·where·다른 모델·undefined는 아니다)", () => {
    const good = [
      "await tx.entryAttachment.create({ data: { sheetEntryId, createdAt: at } });",
      "await db.aiMessage.createMany({ data: [{ threadId, createdAt: startedAt }] });",
      "await db.cellNote.upsert({ where: { id }, create: { createdAt: at }, update: { updatedAt: at } });",
      "await db.session.update({ where: { id }, data: { lastSeenAt } });",
    ];
    expect(writesExplicit(good[0], "EntryAttachment", "createdAt")).toBe(true);
    expect(writesExplicit(good[1], "AiMessage", "createdAt")).toBe(true);
    expect(writesExplicit(good[2], "CellNote", "createdAt")).toBe(true);
    expect(writesExplicit(good[2], "CellNote", "updatedAt")).toBe(true);
    expect(writesExplicit(good[3], "Session", "lastSeenAt")).toBe(true);
    const bad = [
      ["await tx.entryAttachment.create({ data: { sheetEntryId } });", "EntryAttachment"],
      ["await tx.entryAttachment.findMany({ select: { createdAt: true }, orderBy: { createdAt: \"desc\" }, where: { createdAt: { lt: at } } });", "EntryAttachment"],
      ["await tx.entryAttachment.create({ data: { createdAt: undefined } });", "EntryAttachment"],
      ["await tx.sheetEntry.create({ data: { createdAt: at } });", "EntryAttachment"],
      ["await tx.entryAttachment.update({ where: { createdAt: at }, data: { name } });", "EntryAttachment"],
    ] as const;
    for (const [source, model] of bad) expect(writesExplicit(source, model, "createdAt"), source).toBe(false);
  });

  it("모든 분류에 사유가 있다", () => {
    for (const [key, kind] of Object.entries(FIELDS)) expect(kind.reason.length, key).toBeGreaterThan(8);
  });
});

describe("raw SQL의 DB 시계(now()·CURRENT_*)는 허용 목록 밖에서 쓰지 않는다", () => {
  const files = [...sourceFiles(join(root, "src")), ...sourceFiles(join(root, "worker", "src"))].map((p) => ({ path: relative(root, p), text: readFileSync(p, "utf8") }));

  it("허용 목록과 개수가 정확히 같다", () => {
    const found = Object.fromEntries(files.map((f) => [f.path, rawClockUses(f.text)]).filter(([, n]) => (n as number) > 0));
    expect(found).toEqual(Object.fromEntries(Object.entries(RAW_NOW_ALLOWED).map(([p, a]) => [p, a.count])));
  });

  it("검사가 위반 예를 실제로 잡는다", () => {
    const bad = [
      "await db.$queryRaw`SELECT now()`",
      "await tx.$executeRaw`UPDATE t SET a = CURRENT_TIMESTAMP WHERE id = ${id}`",
      "await db.$queryRawUnsafe(\"select current_date\")",
      "await db.$executeRawUnsafe(`update t set a = ${x}, b = clock_timestamp()`)",
      "await db.$queryRaw`SELECT * FROM t WHERE at > now() - interval '1 day'`",
    ];
    for (const source of bad) expect(rawClockUses(source), source).toBeGreaterThan(0);
    for (const good of ["const t = now();", "await db.$queryRaw`SELECT ${now()}::timestamptz`", "await db.$queryRaw`SELECT 1`", "const s = 'now()'"]) {
      expect(rawClockUses(good), good).toBe(0);
    }
  });
});
