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
  "SheetTemplate.createdAt": real("템플릿 목록 표시용"),
  "SheetTemplate.updatedAt": real("템플릿 목록 표시용"),
  "StudentLink.createdAt": real("기록용. now()와 비교하지 않는다"),
  "SheetDueExtension.createdAt": real("기록용. now()와 비교하지 않는다(판정은 untilAt)"),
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
  "src/modules/ai/budget.ts": { count: 6, reason: "ai_usage_daily·ai_global의 updated_at(표시용) 갱신뿐이다. 날짜 판정은 앱이 now()로 계산해 넘긴다" },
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

// 파일마다 한 번만 해석한다. 쓰기 검사는 (열 × 쓰기 종류)마다 모든 파일을 보므로, 매번 해석하면 부하 때 시험 제한 5초를 넘긴다(이슈 324).
const parsed = new Map<string, ts.SourceFile>();
function parse(source: string): ts.SourceFile {
  let sf = parsed.get(source);
  if (!sf) parsed.set(source, (sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)));
  return sf;
}

const RAW_CALLS = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);
const SQL_CLOCK = /\b(now\(\)|current_timestamp|current_date|current_time|localtimestamp|localtime|clock_timestamp\(\)|statement_timestamp\(\)|transaction_timestamp\(\)|timeofday\(\))/gi;

/** raw 쿼리(태그드 템플릿·Unsafe 호출)의 고정 문자열 부분에서 DB 시계 사용 횟수를 센다. */
function rawClockUses(source: string): number {
  const sf = parse(source);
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

const CREATE_METHODS = new Set(["create", "createMany", "createManyAndReturn"]);
const UPDATE_METHODS = new Set(["update", "updateMany"]);

// 명시하지 않아도 되는 쓰기: `모델.필드` → 파일 경로와 사유. (지금은 없다. 새로 생기면 사유를 적는다.)
const WRITE_EXEMPT: Record<string, { file: string; reason: string }[]> = {};

type WriteKind = "create" | "update";
/** schema의 필드가 쓰기마다 명시돼야 하는 종류: @default(now())는 모든 create, @updatedAt은 모든 update. */
function requiredWrites(schema: string): Record<string, WriteKind[]> {
  const out: Record<string, WriteKind[]> = {};
  let model = "";
  for (const line of schema.split("\n")) {
    const m = /^model\s+(\w+)\s*\{/.exec(line);
    if (m) model = m[1];
    else if (/^\}/.test(line)) model = "";
    const f = /^\s+(\w+)\s+DateTime\??\s(.*)/.exec(line);
    if (!model || !f) continue;
    const kinds: WriteKind[] = [];
    if (f[2].includes("@default(now())")) kinds.push("create");
    if (f[2].includes("@updatedAt")) kinds.push("update");
    if (kinds.length > 0) out[`${model}.${f[1]}`] = kinds;
  }
  return out;
}

/**
 * `<아무거나>.<model>.<쓰기 메서드>(...)` 하나하나가 field를 undefined가 아닌 값으로 명시하는지 본다(같은 모델의 다른 쓰기가 명시했다고 통과하지 않는다).
 * create 계열은 data(createMany는 배열의 모든 원소)와 upsert.create, update 계열은 data와 upsert.update를 본다. select·orderBy·where의 같은 이름은 세지 않는다.
 * 객체 리터럴이 아니거나 spread가 섞여 확인할 수 없는 쓰기도 명시하지 않은 것으로 본다. 명시하지 않은 쓰기의 위치(줄)를 돌려준다.
 */
function writesMissing(source: string, model: string, field: string, kind: WriteKind): number[] {
  const sf = parse(source);
  const delegate = model[0].toLowerCase() + model.slice(1);
  const missing: number[] = [];
  const hasField = (e: ts.Expression): boolean => {
    const x = ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) ? e.expression : e;
    if (ts.isArrayLiteralExpression(x)) return x.elements.length > 0 && x.elements.every((el) => ts.isExpression(el) && hasField(el));
    if (!ts.isObjectLiteralExpression(x)) return false;
    return x.properties.some(
      (p) =>
        (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === field && !(ts.isIdentifier(p.initializer) && p.initializer.text === "undefined")) ||
        (ts.isShorthandPropertyAssignment(p) && p.name.text === field),
    );
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      const arg = node.arguments[0];
      if (ts.isPropertyAccessExpression(receiver) && receiver.name.text === delegate && arg && ts.isObjectLiteralExpression(arg)) {
        const prop = (name: string) => arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name);
        const targets: ts.Expression[] = [];
        if (kind === "create" && CREATE_METHODS.has(method)) targets.push(prop("data")?.initializer ?? arg);
        if (kind === "update" && UPDATE_METHODS.has(method)) targets.push(prop("data")?.initializer ?? arg);
        if (method === "upsert") targets.push(prop(kind)?.initializer ?? arg);
        for (const t of targets) if (!hasField(t)) missing.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return missing;
}

describe("DB가 실제 시각으로 채우는 시각 열은 전부 분류돼 있다 (ADR 0025 2절)", () => {
  const fields = dbClockFields(SCHEMA);

  it("schema.prisma의 @default(now())·@updatedAt 필드가 분류표와 정확히 같다", () => {
    expect(fields.length).toBeGreaterThan(15);
    expect([...fields].sort()).toEqual(Object.keys(FIELDS).sort());
  });

  it("explicit로 분류한 열은 그 모델의 모든 쓰기가 명시한다(@default(now())는 create마다, @updatedAt은 update마다)", () => {
    const required = requiredWrites(SCHEMA);
    const files = [...sourceFiles(join(root, "src", "modules")), ...sourceFiles(join(root, "src", "app"))].map((p) => ({ path: relative(root, p), text: readFileSync(p, "utf8") }));
    const violations: string[] = [];
    for (const [key, kind] of Object.entries(FIELDS)) {
      if (kind.kind !== "explicit") continue;
      const [model, field] = key.split(".");
      for (const writeKind of required[key] ?? []) {
        for (const f of files) {
          if (WRITE_EXEMPT[key]?.some((e) => e.file === f.path)) continue;
          for (const line of writesMissing(f.text, model, field, writeKind)) violations.push(`${f.path}:${line} ${key} (${writeKind})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("explicit 열이 최소 한 번은 실제로 쓰인다(검사가 아무것도 안 보는 일을 막는다)", () => {
    const files = [...sourceFiles(join(root, "src", "modules")), ...sourceFiles(join(root, "src", "app"))].map((p) => readFileSync(p, "utf8"));
    const unseen = Object.entries(FIELDS)
      .filter(([, kind]) => kind.kind === "explicit")
      .map(([key]) => key)
      .filter((key) => !files.some((text) => new RegExp(`\\b${key.split(".")[1]}\\b`).test(text)));
    expect(unseen).toEqual([]);
  });

  it("쓰기 하나하나를 본다: 같은 모델의 다른 쓰기가 명시해도 빠진 쓰기는 실패한다 (ai/service.ts user 메시지 변이)", () => {
    const user = "await tx.aiMessage.create({ data: { threadId, role: \"user\", createdAt: r.startedAt } });";
    const assistant = "await tx.aiMessage.create({ data: { threadId, role: \"assistant\", createdAt: r.startedAt } });";
    expect(writesMissing(`${user}\n${assistant}`, "AiMessage", "createdAt", "create")).toEqual([]);
    expect(writesMissing(`${user.replace(", createdAt: r.startedAt", "")}\n${assistant}`, "AiMessage", "createdAt", "create")).toEqual([1]);
  });

  it("검사는 쓰기 data 안의 명시만 인정한다(select·orderBy·where·다른 모델·undefined·spread는 아니다)", () => {
    expect(writesMissing("await tx.entryAttachment.create({ data: { sheetEntryId, createdAt: at } });", "EntryAttachment", "createdAt", "create")).toEqual([]);
    expect(writesMissing("await db.aiMessage.createMany({ data: [{ threadId, createdAt: startedAt }, { threadId, createdAt: startedAt }] });", "AiMessage", "createdAt", "create")).toEqual([]);
    expect(writesMissing("await db.cellNote.upsert({ where: { id }, create: { createdAt: at, updatedAt: at }, update: { updatedAt: at } });", "CellNote", "updatedAt", "update")).toEqual([]);
    expect(writesMissing("await db.cellNote.upsert({ where: { id }, create: { createdAt: at }, update: { text } });", "CellNote", "createdAt", "create")).toEqual([]);
    expect(writesMissing("await db.cellNote.update({ where: { id }, data: { text } });", "CellNote", "updatedAt", "update")).toEqual([1]);
    expect(writesMissing("await db.aiMessage.createMany({ data: [{ threadId, createdAt: startedAt }, { threadId }] });", "AiMessage", "createdAt", "create")).toEqual([1]);
    const bad = [
      "await tx.entryAttachment.create({ data: { sheetEntryId } });",
      "await tx.entryAttachment.create({ data: { createdAt: undefined } });",
      "await tx.entryAttachment.create({ data: { ...rest } });",
      "await tx.entryAttachment.create({ data: payload });",
      "await tx.entryAttachment.update({ where: { createdAt: at }, data: { name } });",
    ];
    for (const source of bad) expect(writesMissing(source, "EntryAttachment", "createdAt", "create"), source).toEqual(source.includes(".update(") ? [] : [1]);
    expect(writesMissing("await tx.entryAttachment.findMany({ select: { createdAt: true }, orderBy: { createdAt: \"desc\" } });", "EntryAttachment", "createdAt", "create")).toEqual([]);
    expect(writesMissing("await tx.sheetEntry.create({ data: { createdAt: at } });", "EntryAttachment", "createdAt", "create")).toEqual([]);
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
