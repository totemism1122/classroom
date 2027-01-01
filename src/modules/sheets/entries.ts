import { Prisma } from "@/generated/prisma/client";
import type { SheetEntryStatus } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { loadDeadline, loadDeadlines, writeExtension } from "@/modules/access/deadlines";
import { effectiveDeadline, isBeforeDeadline, type Deadline } from "@/modules/access/rules";
import { record } from "@/modules/audit";
import { removeStored } from "@/modules/files/storage";
import { assertCellAttachments, deleteDroppedAttachments } from "./attachment-cells";
import { canonical } from "./canonical";
import { findMissingRequired, isObservationSheet, studentColumns } from "./cells";
import { applyEntryChanges, checkEntryChanges, type EntryChanges } from "./entry-changes";
import { applyPresets, fillProblemRefs, presentProblemCells, problemRefIds, loadProblemStates, type ProblemStates } from "./problem-cells";
import { jsonbTextBytes } from "./schema";
import { toStudentTemplate, type StudentTemplate } from "./templates";
import { LIMITS, type EntryData, type SheetMode, type TemplateSchema } from "./types";
import { now } from "@/lib/time";

// 학생 엔트리 서비스(이슈 107, ADR 0022 2·3절)와 교사의 재작성 허용.
// 학생 경로의 모든 조회에는 `studentId = session.studentId`와 `template.courseId`를 건다(절대 규칙 2). studentId 조건 없는 선조회는 금지다.
// 라우트의 순서는 가드 → loadOwnEntry/loadWritableTemplate(소유자 조건 조회, 403) → isOpen(423) → 이 파일의 쓰기 함수다.
// 쓰기 함수는 트랜잭션 안에서 다시 소유자 조건으로 읽고(행 잠금 뒤) 형식 400 → teacherOnly 403 → 제출 뒤 403 → 과제 마감 423(ADR 0027) → data 1MiB 초과 413 → 읽기 전용 409 → 버전 409 순으로 검사한다.
// 학생 응답의 teacher는 어떤 경우에도 `{}`다(결정 L). 셀 메모는 결정 D: assessment는 graded일 때만, portfolio는 항상.

export const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");
export const locked = () => new HttpError(403, "제출한 기록은 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.", "entry_locked");

/** 과제 마감(연장 반영)이 지났으면 423. 판정은 access 모듈이 한다(절대 규칙 3). */
export function assertBeforeDeadline(deadline: Deadline, at: Date): void {
  if (isBeforeDeadline(deadline, at)) return;
  throw new HttpError(423, "마감이 지나 저장할 수 없습니다.", "deadline_passed", undefined, { dueAt: effectiveDeadline(deadline)!.toISOString() });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 경로의 엔트리·템플릿 id. 형식이 틀리면 남의 것과 같은 403이다(존재 여부를 알리지 않는다). */
export function ownedPathId(value: string): string {
  if (!UUID.test(value)) throw forbidden();
  return value;
}

/** 마지막 스냅숏에서 이 시간이 지나면 자동 저장이 periodic 스냅숏을 남긴다. */
export const PERIODIC_SNAPSHOT_MS = 10 * 60 * 1000;
/** periodic 스냅숏은 엔트리별 최근 이만큼만 남긴다. */
export const PERIODIC_SNAPSHOT_KEEP = 50;
/** 되돌리기 직전(restore) 스냅숏은 따로 최근 이만큼만 남긴다(ADR 0035). */
export const RESTORE_SNAPSHOT_KEEP = 10;

type Client = Pick<Prisma.TransactionClient, "sheetEntry" | "sheetTemplate" | "cellNote" | "course" | "student" | "sheetEntryVersion" | "auditLog" | "entryAttachment" | "problem">;

// ---- 응답 모양 ----

export type EntryRowView = { id: string; cells: Record<string, unknown> };
export type NoteView = { rowId: string; key: string; body: string; updatedAt: string };
export type EntryView = {
  /** 아직 저장한 적 없으면 null(version 0의 empty) */
  id: string | null;
  templateId: string;
  version: number;
  status: SheetEntryStatus;
  data: { rows: EntryRowView[] };
  /** 학생에게는 항상 빈 객체(결정 L) */
  teacher: Record<string, never>;
  notes: NoteView[];
  submittedAt: string | null;
  gradedAt: string | null;
  reopenedAt: string | null;
  lastSavedAt: string | null;
};
export type MyEntry = { template: StudentTemplate; entry: EntryView; /** 내 과제 마감(연장 반영, ISO). 없으면 null */ dueAt: string | null; /** 그 마감이 지났는가. 서버 시각으로 판정한다. */ duePassed: boolean };

const ENTRY_FIELDS = {
  id: true,
  templateId: true,
  studentId: true,
  dataJson: true,
  status: true,
  version: true,
  score: true,
  submittedAt: true,
  gradedAt: true,
  reopenedAt: true,
  lastSavedAt: true,
  createdAt: true,
  teacherJson: true,
} satisfies Prisma.SheetEntrySelect;
const ENTRY_SELECT = {
  ...ENTRY_FIELDS,
  template: {
    select: {
      id: true,
      title: true,
      mode: true,
      courseId: true,
      schemaJson: true,
      published: true,
      archivedAt: true,
      course: { select: { schoolYear: { select: { readOnly: true } } } },
    },
  },
} satisfies Prisma.SheetEntrySelect;
export type EntryRow = Prisma.SheetEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

export const schemaOf = (row: { schemaJson: unknown }) => row.schemaJson as unknown as TemplateSchema;
export const dataOf = (row: { dataJson: unknown }) => row.dataJson as EntryData;
const iso = (d: Date | null) => d?.toISOString() ?? null;

/** 학생 템플릿 조건: 게시·미보관·관찰기록 표가 아님(결정 H·K). 어긋나면 미게시와 같은 403. */
function assertStudentVisible(template: { published: boolean; archivedAt: Date | null; schemaJson: unknown }): void {
  if (!template.published || template.archivedAt !== null || isObservationSheet(schemaOf(template))) throw forbidden();
}

/** 셀 메모는 결정 D로 학생에게 거른다: assessment는 graded일 때만, portfolio는 항상. */
export const notesVisible = (mode: SheetMode, status: SheetEntryStatus) => mode === "portfolio" || status === "graded";

type RawNote = { entryId: string; rowId: string; columnKey: string; body: string; updatedAt: Date };
type ViewRow = Prisma.SheetEntryGetPayload<{ select: typeof ENTRY_FIELDS }> & { template: { mode: SheetMode; schemaJson: unknown } };

/** 이 엔트리의 메모를 읽어야 하는가(결정 D). 아니면 쿼리도 하지 않는다. */
const wantsNotes = (row: ViewRow) => notesVisible(row.template.mode, row.status);

/** 학생 본인의 메모를 한 번에 읽는다(소유자 조건: 세션 학생). */
async function readNotes(client: Pick<Client, "cellNote">, studentId: string, entryIds: string[]): Promise<RawNote[]> {
  if (entryIds.length === 0) return [];
  return client.cellNote.findMany({
    where: { studentId, entryId: { in: entryIds } },
    select: { entryId: true, rowId: true, columnKey: true, body: true, updatedAt: true },
    orderBy: [{ rowId: "asc" }, { columnKey: "asc" }],
  });
}

/** 학생 열(숨기지 않은 비 teacherOnly)의 메모만. */
function visibleNotes(row: ViewRow, notes: RawNote[]): NoteView[] {
  if (!wantsNotes(row)) return [];
  const columns = new Set(studentColumns(schemaOf(row.template)).map((c) => c.key));
  return notes
    .filter((n) => n.entryId === row.id && columns.has(n.columnKey))
    .map((n) => ({ rowId: n.rowId, key: n.columnKey, body: n.body, updatedAt: n.updatedAt.toISOString() }));
}

/** 학생에게 보이는 셀만(숨긴 열·teacherOnly 열의 값은 data_json에 남아 있어도 주지 않는다). problem_ref 셀은 현재 문항 상태를 곁들여 풀어 쓰고(이슈 110), 교사가 지정한 문항을 얹는다(사용자 결정 T). */
export function visibleRows(schema: TemplateSchema, data: EntryData, states: ProblemStates): EntryRowView[] {
  const keys = new Set(studentColumns(schema).map((c) => c.key));
  return (applyPresets(schema, data).rows ?? []).map((r) => ({ id: r.id, cells: presentProblemCells(schema, Object.fromEntries(Object.entries(r.cells).filter(([k]) => keys.has(k))), states) }));
}

function buildView(row: ViewRow, notes: RawNote[], states: ProblemStates): EntryView {
  return {
    id: row.id,
    templateId: row.templateId,
    version: row.version,
    status: row.status,
    data: { rows: visibleRows(schemaOf(row.template), dataOf(row), states) },
    teacher: {},
    notes: visibleNotes(row, notes),
    submittedAt: iso(row.submittedAt),
    gradedAt: iso(row.gradedAt),
    reopenedAt: iso(row.reopenedAt),
    lastSavedAt: iso(row.lastSavedAt),
  };
}

export async function toView(client: Pick<Client, "cellNote" | "problem">, studentId: string, row: ViewRow & { template: { courseId: string } }): Promise<EntryView> {
  const states = await loadProblemStates(client, row.template.courseId, problemRefIds(schemaOf(row.template), [dataOf(row)]));
  return buildView(row, wantsNotes(row) ? await readNotes(client, studentId, [row.id]) : [], states);
}

/** 저장한 적 없는 엔트리의 가상 응답. 교사가 지정한 문항이 있으면 그 행들만 담긴다(사용자 결정 T). */
const virtualEmpty = (templateId: string, rows: EntryRowView[]): EntryView => ({
  id: null,
  templateId,
  version: 0,
  status: "empty",
  data: { rows },
  teacher: {},
  notes: [],
  submittedAt: null,
  gradedAt: null,
  reopenedAt: null,
  lastSavedAt: null,
});

const versionConflict = (current: EntryView) => new HttpError(409, "다른 곳에서 바뀌었습니다. 최신 내용 위에 다시 저장합니다.", "version_conflict", undefined, { current });

// ---- 읽기 ----

/**
 * 내 강좌의 게시·미보관·관찰기록 표가 아닌 템플릿별 내 엔트리. 저장한 적 없으면 version 0의 empty(GET은 쓰지 않는다).
 * `closedTabs`(closedSheetTabs의 결과)에 든 mode의 템플릿은 읽지도 않는다(ADR 0024 2절). 일부러 필수 인자라 호출부가 시간대 판정을 빼먹을 수 없다.
 */
export async function listMyEntries(studentId: string, courseId: string, closedTabs: readonly SheetMode[], at: Date = now()): Promise<MyEntry[]> {
  return readMyEntries(studentId, courseId, closedTabs, at);
}

/** 내 수행평가만(학생 홈의 「지금 할 것」). 포트폴리오의 본문·메모·참조 문항은 읽지 않는다. */
export async function listMyAssessments(studentId: string, courseId: string, closedTabs: readonly SheetMode[]): Promise<MyEntry[]> {
  return readMyEntries(studentId, courseId, [...closedTabs, "portfolio"], now());
}

async function readMyEntries(studentId: string, courseId: string, skippedModes: readonly SheetMode[], at: Date): Promise<MyEntry[]> {
  const templates = await db.sheetTemplate.findMany({
    where: { courseId, published: true, archivedAt: null, mode: { notIn: [...skippedModes] } },
    select: { id: true, title: true, mode: true, schemaJson: true, entries: { where: { studentId }, select: ENTRY_FIELDS } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const shown = templates.filter((t) => !isObservationSheet(schemaOf(t)));
  const wanted = shown.flatMap((t) => t.entries.map((e) => ({ ...e, template: t }))).filter(wantsNotes).map((e) => e.id);
  const notes = await readNotes(db, studentId, wanted);
  const states = await loadProblemStates(db, courseId, [...new Set(shown.flatMap((t) => problemRefIds(schemaOf(t), t.entries.map(dataOf))))]);
  const deadlines = await loadDeadlines(db, courseId, studentId, shown.map((t) => t.id));
  return shown.map((template) => {
    const mine = template.entries[0];
    const deadline = deadlines.get(template.id);
    return {
      template: toStudentTemplate(template),
      entry: mine ? buildView({ ...mine, template }, notes, states) : virtualEmpty(template.id, visibleRows(schemaOf(template), {}, states)),
      dueAt: (deadline && effectiveDeadline(deadline)?.toISOString()) ?? null,
      duePassed: deadline !== undefined && !isBeforeDeadline(deadline, at),
    };
  });
}

// ---- 소유자 조건 조회(라우트가 isOpen 앞에서 부른다) ----

/** 내 엔트리와 그 템플릿. 없거나 남의 것·미게시·보관·관찰기록 표이면 모두 403. */
export async function loadOwnEntry(studentId: string, courseId: string, entryId: string, client: Pick<Client, "sheetEntry"> = db): Promise<EntryRow> {
  const row = await client.sheetEntry.findFirst({ where: { id: entryId, studentId, template: { courseId } }, select: ENTRY_SELECT });
  if (!row) throw forbidden();
  assertStudentVisible(row.template);
  return row;
}

const WRITABLE_TEMPLATE_SELECT = { id: true, mode: true, schemaJson: true, published: true, archivedAt: true } satisfies Prisma.SheetTemplateSelect;

/** 첫 저장 대상 템플릿(이 강좌의 게시·미보관·관찰기록 표가 아닌 것). 아니면 403. */
export async function loadWritableTemplate(courseId: string, templateId: string, client: Pick<Client, "sheetTemplate"> = db) {
  const template = await client.sheetTemplate.findFirst({ where: { id: templateId, courseId }, select: WRITABLE_TEMPLATE_SELECT });
  if (!template) throw forbidden();
  assertStudentVisible(template);
  return template;
}

/** 읽기 전용 학년도의 학생 쓰기는 409(사용자 결정 C). */
export function assertEntryWritable(row: { template: { course: { schoolYear: { readOnly: boolean } } } }): void {
  if (row.template.course.schoolYear.readOnly) throw new HttpError(409, "읽기 전용 학년도입니다.", "read_only");
}

// ---- 스냅숏 ----

export type SnapshotSource = { id: string; version: number; dataJson: unknown; teacherJson: unknown; status: SheetEntryStatus; score: Prisma.Decimal | null; submittedAt: Date | null; gradedAt: Date | null };

/** 쓰기 직후 상태를 그대로 복사한다(ADR 0022 1절). 엔트리를 쓴 같은 트랜잭션에서 부른다. */
export async function snapshot(tx: Pick<Client, "sheetEntryVersion">, studentId: string, row: SnapshotSource, reason: "submit" | "reopen" | "periodic" | "grade" | "regrade" | "restore", at: Date): Promise<void> {
  await tx.sheetEntryVersion.create({
    data: {
      entryId: row.id,
      studentId,
      version: row.version,
      dataJson: row.dataJson as Prisma.InputJsonObject,
      teacherJson: row.teacherJson as Prisma.InputJsonObject,
      status: row.status,
      score: row.score,
      submittedAt: row.submittedAt,
      gradedAt: row.gradedAt,
      reason,
      createdAt: at,
    },
  });
}

/** 이 사유의 스냅숏을 최근 keep개만 남긴다. */
async function pruneSnapshots(tx: Client, studentId: string, entryId: string, reason: "periodic" | "restore", keep: number): Promise<void> {
  const stale = await tx.sheetEntryVersion.findMany({ where: { entryId, studentId, reason }, orderBy: { version: "desc" }, skip: keep, select: { id: true } });
  if (stale.length > 0) await tx.sheetEntryVersion.deleteMany({ where: { id: { in: stale.map((s) => s.id) }, entryId, studentId } });
}

/** 마지막 스냅숏(없으면 엔트리를 만든 때)에서 10분 이상 지났으면 periodic을 남기고 최근 50개만 둔다. 되돌리기 직전 것은 기준에서 뺀다(ADR 0035). */
async function maybePeriodicSnapshot(tx: Client, studentId: string, row: EntryRow, at: Date): Promise<void> {
  const last = await tx.sheetEntryVersion.findFirst({ where: { entryId: row.id, studentId, reason: { not: "restore" } }, orderBy: { version: "desc" }, select: { createdAt: true } });
  const baseline = last?.createdAt ?? row.createdAt;
  if (at.getTime() - baseline.getTime() < PERIODIC_SNAPSHOT_MS) return;
  await snapshot(tx, studentId, row, "periodic", at);
  await pruneSnapshots(tx, studentId, row.id, "periodic", PERIODIC_SNAPSHOT_KEEP);
}

/** 되돌리기가 덮어쓰기 전의 상태를 남긴다. 지금 version의 스냅숏이 이미 있으면 그것이 직전 상태다. */
export async function snapshotBeforeRestore(tx: Prisma.TransactionClient, studentId: string, row: EntryRow, at: Date): Promise<void> {
  const same = await tx.sheetEntryVersion.findFirst({ where: { entryId: row.id, studentId, version: row.version }, select: { id: true } });
  if (same) return;
  await snapshot(tx, studentId, row, "restore", at);
  await pruneSnapshots(tx, studentId, row.id, "restore", RESTORE_SNAPSHOT_KEEP);
}

// ---- 쓰기 ----

export type Scope = { studentId: string; courseId: string };

/**
 * 템플릿(FOR KEY SHARE) → 엔트리(FOR UPDATE) 순서로 소유자 조건으로 잠근 뒤 마감 자료를 읽는다(ADR 0027 5절). 잠그지 못하면(없음·남의 것) 403.
 * 교사의 마감·연장 변경은 템플릿을 FOR UPDATE로 잠그므로, 변경이 커밋된 뒤에 옛 마감으로 커밋되는 쓰기는 없다. 판정 시각은 이 함수 뒤에 읽는다.
 */
export async function lockOwnEntry(tx: Prisma.TransactionClient, { studentId, courseId }: Scope, entryId: string): Promise<Deadline> {
  const templates = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM sheet_templates t JOIN sheet_entries e ON e.template_id = t.id
    WHERE e.id = ${entryId}::uuid AND e.student_id = ${studentId}::uuid AND t.course_id = ${courseId}::uuid FOR KEY SHARE OF t`;
  if (templates.length !== 1) throw forbidden();
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_entries WHERE id = ${entryId}::uuid AND student_id = ${studentId}::uuid FOR UPDATE`;
  if (rows.length !== 1) throw forbidden();
  return loadDeadline(tx, courseId, studentId, templates[0].id);
}

function assertDataSize(data: unknown): void {
  if (jsonbTextBytes(data) > LIMITS.entryDataBytes) throw new HttpError(413, "한 표에 쓸 수 있는 크기를 넘었습니다.", "entry_too_large");
}

/** 학생 입력(data_json)을 바꾸는 쓰기의 공통 끝: version을 올려 저장하고(version이 그대로일 때만) periodic 스냅숏 규칙을 따른다. 같은 트랜잭션에서 부른다. */
export async function commitDataChange(tx: Prisma.TransactionClient, scope: Scope, row: EntryRow, next: unknown, at: Date): Promise<EntryView> {
  const done = await tx.sheetEntry.updateMany({
    where: { id: row.id, studentId: scope.studentId, version: row.version },
    data: { dataJson: next as Prisma.InputJsonObject, status: "draft", version: { increment: 1 }, lastSavedAt: at, updatedAt: at },
  });
  if (done.count !== 1) throw versionConflict(await toView(tx, scope.studentId, row));
  const saved = await loadOwnEntry(scope.studentId, scope.courseId, row.id, tx);
  await maybePeriodicSnapshot(tx, scope.studentId, saved, at);
  return toView(tx, scope.studentId, saved);
}

/**
 * 자동 저장(PATCH). 바뀐 셀·행 연산만 받아 반영하고 version을 1 올린다. empty → draft는 첫 변경에서.
 * 내용이 바뀌지 않는 요청(같은 값 재전송)은 쓰지 않고 현재 상태를 돌려준다(version 불변). expected와 현재 version이 다르면 409(현재 상태 포함).
 * image 셀의 id는 이 엔트리·열·행의 첨부여야 하고(400 invalid_attachment), 셀에서 빠지거나 행과 함께 지워진 첨부는 같은 트랜잭션에서 행을 지우고 파일은 커밋 뒤에 지운다(이슈 109).
 */
export async function saveEntryChanges(scope: Scope, entryId: string, expected: number, changes: EntryChanges, at?: Date): Promise<EntryView> {
  return writeEntryChanges(scope, entryId, expected, async () => changes, { at });
}

/**
 * 학생 입력을 고치는 모든 쓰기의 검사와 적용. 변경은 엔트리를 잠근 뒤 같은 트랜잭션에서 지금 행으로 만든다(되돌리기, ADR 0035).
 * `beforeWrite`는 내용이 실제로 바뀔 때만, 모든 검사를 지난 뒤에 부른다.
 */
export async function writeEntryChanges(
  scope: Scope,
  entryId: string,
  expected: number,
  changesFor: (tx: Prisma.TransactionClient, row: EntryRow) => Promise<EntryChanges>,
  { at, beforeWrite }: { at?: Date; beforeWrite?: (tx: Prisma.TransactionClient, row: EntryRow, when: Date) => Promise<void> } = {},
): Promise<EntryView> {
  const dropped: string[] = [];
  const view = await db.$transaction(async (tx) => {
    const deadline = await lockOwnEntry(tx, scope, entryId);
    const when = at ?? now();
    const row = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
    const schema = schemaOf(row.template);

    const checked = checkEntryChanges(schema, await changesFor(tx, row)); // ④ 400, ⑤ 403
    if (row.status === "submitted" || row.status === "graded") throw locked(); // ⑥
    assertBeforeDeadline(deadline, when);
    await assertCellAttachments(tx, scope.studentId, entryId, schema, checked.cells);
    checked.cells = await fillProblemRefs(tx, scope.courseId, schema, checked.cells);
    const before = { rows: dataOf(row).rows ?? [] };
    const next = applyEntryChanges(schema, dataOf(row), checked);
    assertDataSize(next);
    assertEntryWritable(row); // ⑦
    if (row.version !== expected) throw versionConflict(await toView(tx, scope.studentId, row)); // ⑧

    if (canonical(next) === canonical(before)) return toView(tx, scope.studentId, row);
    await beforeWrite?.(tx, row, when);
    const saved = await commitDataChange(tx, scope, row, next, when);
    dropped.push(...(await deleteDroppedAttachments(tx, scope.studentId, entryId, schema, before, next, checked.rows.remove)));
    return saved;
  });
  await removeStored(dropped);
  return view;
}

/**
 * 첫 저장(POST): 행이 없는 학생이 처음 쓸 때 엔트리를 만든다(draft, version 1). 적용 결과에 행이 없으면 만들지 않고 version 0의 empty를 돌려준다(id null).
 * 트랜잭션 첫머리에 템플릿 행을 FOR KEY SHARE로 잠근 뒤에 게시·보관·관찰기록 표·mode를 읽는다(템플릿 수정·삭제의 FOR UPDATE와 직렬화, 잠금 순서 템플릿 → 엔트리, ADR 0022 3절).
 * `mode`는 라우트가 isOpen에 쓴 값이다. 잠근 뒤의 mode가 다르면(엔트리가 없는 템플릿은 mode를 바꿀 수 있다) 시간대를 잘못 검사한 것이므로 409 template_stale로 다시 시도하게 한다.
 * 이미 엔트리가 있으면(같은 학생의 동시 첫 저장 포함) 유일 제약 위반 → 409 version_conflict와 현재 엔트리.
 */
export async function createFirstEntry(scope: Scope, templateId: string, mode: SheetMode, changes: EntryChanges, at?: Date): Promise<EntryView> {
  try {
    return await db.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_templates WHERE id = ${templateId}::uuid AND course_id = ${scope.courseId}::uuid FOR KEY SHARE`;
      if (lockedRows.length !== 1) throw forbidden();
      const template = await loadWritableTemplate(scope.courseId, templateId, tx);
      if (template.mode !== mode) throw new HttpError(409, "템플릿이 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.", "template_stale");
      const schema = schemaOf(template);

      const checked = checkEntryChanges(schema, changes);
      const existing = await tx.sheetEntry.findFirst({ where: { templateId, studentId: scope.studentId, template: { courseId: scope.courseId } }, select: ENTRY_SELECT });
      if (existing) throw versionConflict(await toView(tx, scope.studentId, existing)); // 마감보다 먼저: 화면이 서버 내용을 받는다(ADR 0027 6절)
      const when = at ?? now();
      assertBeforeDeadline(await loadDeadline(tx, scope.courseId, scope.studentId, templateId), when);
      await assertCellAttachments(tx, scope.studentId, null, schema, checked.cells); // 엔트리가 없으니 올린 사진도 없다
      checked.cells = await fillProblemRefs(tx, scope.courseId, schema, checked.cells);
      const data = applyEntryChanges(schema, {}, checked);
      assertDataSize(data);
      const course = await tx.course.findFirstOrThrow({ where: { id: scope.courseId }, select: { schoolYear: { select: { readOnly: true } } } });
      assertEntryWritable({ template: { course } });
      if (data.rows.length === 0) {
        // 내용이 없으면 행을 만들지 않는다(교사 화면에서 '미작성' 유지).
        return virtualEmpty(templateId, visibleRows(schema, {}, await loadProblemStates(tx, scope.courseId, problemRefIds(schema, []))));
      }

      const created = await tx.sheetEntry.create({
        data: { templateId, studentId: scope.studentId, dataJson: data as unknown as Prisma.InputJsonObject, status: "draft", version: 1, lastSavedAt: when, createdAt: when, updatedAt: when },
        select: { id: true },
      });
      return toView(tx, scope.studentId, await loadOwnEntry(scope.studentId, scope.courseId, created.id, tx));
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const existing = await db.sheetEntry.findFirst({ where: { templateId, studentId: scope.studentId, template: { courseId: scope.courseId } }, select: ENTRY_SELECT });
        if (existing) throw versionConflict(await toView(db, scope.studentId, existing));
        throw forbidden();
      }
      if (error.code === "P2003") throw forbidden(); // 기다리는 동안 템플릿이 지워졌다
    }
    throw error;
  }
}

/**
 * 제출(POST submit): assessment만. 학생이 누른 요청으로만 submitted가 된다(자동 제출 경로는 없다).
 * 순서: portfolio 400 → 제출 뒤 403 → 마감 423 → empty 400 → 필수 열 빠짐 400 → 읽기 전용 409 → (If-Match가 있으면) 버전 409.
 * If-Match는 선택이다: 제출은 서버가 가진 최신 내용을 확정하는 동작이라 없어도 되고, 보내면 그 버전과 같을 때만 제출한다.
 */
export async function submitEntry(scope: Scope, entryId: string, expected: number | null, at?: Date): Promise<EntryView> {
  return db.$transaction(async (tx) => {
    const deadline = await lockOwnEntry(tx, scope, entryId);
    const when = at ?? now();
    const row = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
    const schema = schemaOf(row.template);

    if (row.template.mode !== "assessment") throw new HttpError(400, "포트폴리오는 제출하지 않고 계속 쌓아 갑니다.", "not_submittable");
    if (row.status === "submitted" || row.status === "graded") throw locked();
    assertBeforeDeadline(deadline, when);
    if (row.status === "empty") throw new HttpError(400, "아직 저장한 내용이 없어 제출할 수 없습니다.", "entry_empty");
    const missing = findMissingRequired(schema, dataOf(row));
    if (missing.length > 0) {
      const message = missing.length > 1 ? `${missing[0].message} (외 ${missing.length - 1}건)` : missing[0].message;
      throw new HttpError(400, message, "required_missing", undefined, { missing });
    }
    assertEntryWritable(row);
    if (expected !== null && row.version !== expected) throw versionConflict(await toView(tx, scope.studentId, row));

    const done = await tx.sheetEntry.updateMany({
      where: { id: row.id, studentId: scope.studentId, version: row.version },
      data: { status: "submitted", submittedAt: when, version: { increment: 1 }, updatedAt: when },
    });
    if (done.count !== 1) throw versionConflict(await toView(tx, scope.studentId, row));
    const saved = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
    await snapshot(tx, scope.studentId, saved, "submit", when);
    const student = await tx.student.findFirstOrThrow({ where: { id: scope.studentId }, select: { number: true } });
    await record({ actorType: "student", actorId: scope.studentId, courseId: scope.courseId, action: "sheet.submit", target: saved.id, meta: { templateId: saved.templateId, studentNumber: student.number } }, tx);
    return toView(tx, scope.studentId, saved);
  });
}

// ---- 교사: 재작성 허용 ----

export type ReopenedEntry = { id: string; templateId: string; status: SheetEntryStatus; version: number; submittedAt: null; gradedAt: null; reopenedAt: string };

/**
 * 재작성 허용: submitted·graded → draft. submitted_at·graded_at을 지우고 reopened_at을 기록하며 version을 올리고 reopen 스냅숏(직후 상태)과 audit sheet.reopen을 남긴다.
 * 학생 입력·교사 값·점수·메모는 그대로다. 소유 교사의 강좌 엔트리만(없거나 남의 것은 403), 읽기 전용 학년도는 409. 학생의 열람 시간대와 무관해 isOpen을 부르지 않는다.
 * 관찰기록 표(결정 H)의 '기록 완료'(graded)도 같은 규칙으로 draft로 돌아간다.
 * 그 학생의 실제 마감이 지났으면 extendUntil(아직 오지 않은 시각)을 함께 받아 연장한다. 없으면 409 extension_required(ADR 0027 7절).
 */
export async function reopenEntry(teacherId: string, courseId: string, entryId: string, extendUntil: Date | null = null, at?: Date): Promise<ReopenedEntry> {
  const owned = { id: entryId, template: { courseId, course: { teacherId } } } satisfies Prisma.SheetEntryWhereInput;
  return db.$transaction(async (tx) => {
    // 잠금 순서 템플릿 → 엔트리(ADR 0022 3절). 연장을 함께 쓰므로 템플릿은 FOR UPDATE다.
    await tx.$queryRaw`
      SELECT t.id FROM sheet_templates t JOIN sheet_entries e ON e.template_id = t.id JOIN courses c ON c.id = t.course_id
      WHERE e.id = ${entryId}::uuid AND t.course_id = ${courseId}::uuid AND c.teacher_id = ${teacherId}::uuid FOR UPDATE OF t`;
    const lockedRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM sheet_entries e JOIN sheet_templates t ON t.id = e.template_id JOIN courses c ON c.id = t.course_id
      WHERE e.id = ${entryId}::uuid AND t.course_id = ${courseId}::uuid AND c.teacher_id = ${teacherId}::uuid FOR UPDATE OF e`;
    if (lockedRows.length !== 1) throw forbidden();
    const row = await tx.sheetEntry.findFirst({ where: owned, select: { ...ENTRY_SELECT, student: { select: { number: true } } } });
    if (!row) throw forbidden();
    assertEntryWritable(row);
    if (row.status !== "submitted" && row.status !== "graded") {
      throw new HttpError(409, "제출했거나 채점이 끝난 기록만 재작성을 허용할 수 있습니다.", "not_reopenable");
    }
    const when = at ?? now();
    const deadline = await loadDeadline(tx, courseId, row.studentId, row.templateId);
    if (!isBeforeDeadline(deadline, when)) {
      if (!extendUntil || !isBeforeDeadline({ ...deadline, extendedUntil: extendUntil }, when)) {
        throw new HttpError(409, "이 학생은 마감이 지났습니다. 연장 시각을 함께 정해 주세요.", "extension_required", undefined, { dueAt: effectiveDeadline(deadline)!.toISOString() });
      }
      await writeExtension(tx, { teacherId, courseId, templateId: row.templateId, studentId: row.studentId, studentNumber: row.student.number, until: extendUntil });
    }
    const done = await tx.sheetEntry.updateMany({
      where: { ...owned, version: row.version },
      data: { status: "draft", submittedAt: null, gradedAt: null, reopenedAt: when, version: { increment: 1 }, updatedAt: when },
    });
    if (done.count !== 1) throw new HttpError(409, "다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 시도하세요.", "version_conflict");
    const saved = await tx.sheetEntry.findFirstOrThrow({ where: owned, select: ENTRY_SELECT });
    await snapshot(tx, saved.studentId, saved, "reopen", when);
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "sheet.reopen", target: saved.id, meta: { templateId: saved.templateId, studentNumber: row.student.number } }, tx);
    return { id: saved.id, templateId: saved.templateId, status: saved.status, version: saved.version, submittedAt: null, gradedAt: null, reopenedAt: when.toISOString() };
  });
}
