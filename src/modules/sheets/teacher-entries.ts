import { Prisma } from "@/generated/prisma/client";
import type { SheetEntryStatus } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { listExtensions, loadDeadline } from "@/modules/access/deadlines";
import { effectiveDeadline } from "@/modules/access/rules";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { preservedAttachmentIds, referencedAttachmentIds } from "./attachment-cells";
import { isObservationSheet, studentColumns, teacherColumns } from "./cells";
import { dataOf, forbidden, schemaOf } from "./entries";
import { applyPresets, loadProblemStates, presentTeacherProblemCells, problemRefIds } from "./problem-cells";
import type { SheetMode, TeacherData, TemplateSchema } from "./types";
import { now } from "@/lib/time";

// 교사 열람 서비스(이슈 111, ADR 0022 2절 '이슈 111' 판단). 모든 조회는 소유자 조건 `template: { courseId, course: { teacherId } }`를 건다(절대 규칙 2, owner도 마찬가지).
// 남의 엔트리·없는 엔트리는 같은 403이다(존재 여부를 알리지 않는다). 교사는 학생 입력을 쓰지 않으므로(절대 규칙 4) 이 파일은 읽기와 엔트리 만들기뿐이고, 쓰기는 teacher-writes.ts다.

export const templateNotFound = () => new HttpError(404, "템플릿을 찾을 수 없습니다.");
const studentNotFound = () => new HttpError(404, "학생을 찾을 수 없습니다.");

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** 교사가 소유한 강좌의 엔트리 조건. */
export const ownedEntry = (teacherId: string, courseId: string, entryId: string) => ({ id: entryId, template: { courseId, course: { teacherId } } }) satisfies Prisma.SheetEntryWhereInput;
const scopeOf = (teacherId: string, courseId: string) => ({ template: { courseId, course: { teacherId } } }) satisfies Prisma.SheetEntryWhereInput;

// ---- 상태 문구 ----

/** 목록·화면의 상태 문구(ADR 0022 2절). */
export function statusLabel(mode: SheetMode, observation: boolean, status: SheetEntryStatus): string {
  if (observation) return status === "graded" ? "기록 완료" : status === "draft" ? "기록 중" : "기록 없음";
  if (status === "graded") return "채점 완료";
  if (status === "submitted") return "제출";
  if (status === "draft") return mode === "portfolio" ? "작성 중" : "미제출(임시저장)";
  return "미작성";
}

// ---- 응답 모양 ----

export type TeacherNoteView = { id: string; rowId: string; key: string; body: string; updatedAt: string };
export type TeacherAttachmentView = { id: string; rowId: string; key: string; name: string; size: number; /** 셀에는 없고 제출본에만 남은 사진(결정 Q) */ preserved: boolean };
export type TeacherEntry = {
  id: string;
  templateId: string;
  version: number;
  status: SheetEntryStatus;
  label: string;
  /** 엔트리 총점(결정 M: 교사 화면 전용) */
  score: number | null;
  student: { id: string; number: number; name: string | null; movedAway: boolean; inactive: boolean };
  /** 숨기지 않은 학생 열의 값만 */
  data: { rows: { id: string; cells: Record<string, unknown> }[] };
  /** 숨기지 않은 teacherOnly 열의 값만 */
  teacher: { cells: Record<string, Record<string, unknown>> };
  notes: TeacherNoteView[];
  attachments: TeacherAttachmentView[];
  /** 학생이 지운 가변 행 중 교사 값·메모가 남아 있는 행 id */
  removedRows: string[];
  /** 연장을 반영한 이 학생의 실제 마감(마감 없는 과제는 null) */
  dueAt: string | null;
  submittedAt: string | null;
  gradedAt: string | null;
  reopenedAt: string | null;
  lastSavedAt: string | null;
};
export type TeacherTemplateInfo = { id: string; title: string; mode: SheetMode; observation: boolean; published: boolean; archivedAt: string | null; schema: TemplateSchema; readOnly: boolean };

const ENTRY_SELECT = {
  id: true,
  templateId: true,
  studentId: true,
  dataJson: true,
  teacherJson: true,
  status: true,
  version: true,
  score: true,
  submittedAt: true,
  gradedAt: true,
  reopenedAt: true,
  lastSavedAt: true,
  student: { select: { id: true, number: true, name: true, courseId: true, status: true } },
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
export type TeacherEntryRow = Prisma.SheetEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

type Client = Pick<Prisma.TransactionClient, "sheetEntry" | "cellNote" | "entryAttachment" | "sheetEntryVersion" | "problem" | "sheetTemplate" | "sheetDueExtension">;

export const teacherOf = (row: { teacherJson: unknown }) => row.teacherJson as TeacherData;
export const scoreOf = (row: { score: Prisma.Decimal | null }) => row.score?.toNumber() ?? null;

/** 내 강좌의 엔트리와 그 템플릿·학생. 없거나 남의 것이면 403. */
export async function loadTeacherEntry(client: Pick<Client, "sheetEntry">, teacherId: string, courseId: string, entryId: string): Promise<TeacherEntryRow> {
  const row = await client.sheetEntry.findFirst({ where: ownedEntry(teacherId, courseId, entryId), select: ENTRY_SELECT });
  if (!row) throw forbidden();
  return row;
}

/** 엔트리 행을 소유 교사의 조건으로 잠근다(학생 쓰기·재작성 허용과 같은 FOR UPDATE). 잠그지 못하면 403. */
export async function lockTeacherEntry(tx: Prisma.TransactionClient, teacherId: string, courseId: string, entryId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM sheet_entries e JOIN sheet_templates t ON t.id = e.template_id JOIN courses c ON c.id = t.course_id
    WHERE e.id = ${entryId}::uuid AND t.course_id = ${courseId}::uuid AND c.teacher_id = ${teacherId}::uuid FOR UPDATE OF e`;
  if (rows.length !== 1) throw forbidden();
}

/** 교사 보기: 학생 열은 숨기지 않은 열만, 메모는 결정 D의 거름 없이 전부, problem_ref는 비공개 문항의 요약도 싣는다. */
export async function toTeacherEntry(client: Client, teacherId: string, row: TeacherEntryRow): Promise<TeacherEntry> {
  const schema = schemaOf(row.template);
  const courseId = row.template.courseId;
  const data = dataOf(row);
  const teacher = teacherOf(row);
  const visible = new Set(studentColumns(schema).map((c) => c.key));
  const teacherKeys = new Set(teacherColumns(schema).map((c) => c.key));
  const imageKeys = new Set(studentColumns(schema).filter((c) => c.type === "image").map((c) => c.key));

  const states = await loadProblemStates(client, courseId, problemRefIds(schema, [data]));
  const notes = await client.cellNote.findMany({
    where: { entryId: row.id, studentId: row.studentId, entry: scopeOf(teacherId, courseId) },
    select: { id: true, rowId: true, columnKey: true, body: true, updatedAt: true },
    orderBy: [{ rowId: "asc" }, { columnKey: "asc" }],
  });
  const shownNotes = notes.filter((n) => visible.has(n.columnKey));

  let attachments: TeacherAttachmentView[] = [];
  if (imageKeys.size > 0) {
    const inCell = referencedAttachmentIds(schema, data);
    const kept = await preservedAttachmentIds(client, row.studentId, row.id);
    const rows = await client.entryAttachment.findMany({
      where: { entryId: row.id, studentId: row.studentId, entry: scopeOf(teacherId, courseId), columnKey: { in: [...imageKeys] }, id: { in: [...new Set([...inCell, ...kept])] } },
      select: { id: true, rowId: true, columnKey: true, originalName: true, size: true },
      orderBy: [{ rowId: "asc" }, { createdAt: "asc" }],
    });
    attachments = rows.map((a) => ({ id: a.id, rowId: a.rowId, key: a.columnKey, name: a.originalName, size: a.size, preserved: !inCell.has(a.id) }));
  }

  const dataRows = (applyPresets(schema, data).rows ?? []).map((r) => ({ id: r.id, cells: presentTeacherProblemCells(schema, Object.fromEntries(Object.entries(r.cells).filter(([k]) => visible.has(k))), states) }));
  const teacherCells: Record<string, Record<string, unknown>> = {};
  for (const [rowId, cells] of Object.entries(teacher.cells ?? {})) {
    const kept = Object.fromEntries(Object.entries(cells).filter(([k]) => teacherKeys.has(k)));
    if (Object.keys(kept).length > 0) teacherCells[rowId] = kept;
  }
  const present = new Set(dataRows.map((r) => r.id));
  const removedRows = schema.rowMode === "growable" ? [...new Set([...Object.keys(teacherCells), ...shownNotes.map((n) => n.rowId)])].filter((id) => !present.has(id)).sort() : [];

  return {
    id: row.id,
    templateId: row.templateId,
    version: row.version,
    status: row.status,
    label: statusLabel(row.template.mode, isObservationSheet(schema), row.status),
    score: scoreOf(row),
    student: { id: row.student.id, number: row.student.number, name: row.student.name, movedAway: row.student.courseId !== courseId, inactive: row.student.status === "inactive" },
    data: { rows: dataRows },
    teacher: { cells: teacherCells },
    notes: shownNotes.map((n) => ({ id: n.id, rowId: n.rowId, key: n.columnKey, body: n.body, updatedAt: n.updatedAt.toISOString() })),
    attachments,
    removedRows,
    dueAt: iso(effectiveDeadline(await loadDeadline(client, courseId, row.studentId, row.templateId))),
    submittedAt: iso(row.submittedAt),
    gradedAt: iso(row.gradedAt),
    reopenedAt: iso(row.reopenedAt),
    lastSavedAt: iso(row.lastSavedAt),
  };
}

export function toTemplateInfo(template: TeacherEntryRow["template"]): TeacherTemplateInfo {
  const schema = schemaOf(template);
  return {
    id: template.id,
    title: template.title,
    mode: template.mode,
    observation: isObservationSheet(schema),
    published: template.published,
    archivedAt: iso(template.archivedAt),
    schema,
    readOnly: template.course.schoolYear.readOnly,
  };
}

/** 엔트리 한 건(교사 보기). */
export async function getTeacherEntry(teacherId: string, courseId: string, entryId: string): Promise<{ template: TeacherTemplateInfo; entry: TeacherEntry }> {
  const row = await loadTeacherEntry(db, teacherId, courseId, entryId);
  return { template: toTemplateInfo(row.template), entry: await toTeacherEntry(db, teacherId, row) };
}

// ---- 목록 ----

export type EntryListItem = {
  studentId: string;
  number: number;
  name: string | null;
  /** 엔트리가 없으면 null(미작성·기록 없음) */
  entryId: string | null;
  status: SheetEntryStatus;
  label: string;
  version: number;
  score: number | null;
  lastSavedAt: string | null;
  submittedAt: string | null;
  gradedAt: string | null;
  /** 학생이 다른 강좌로 이동했다(결정 B) */
  movedAway: boolean;
  /** 같은 강좌에서 비활성이다 */
  inactive: boolean;
  /** 이 학생의 연장 시각(없으면 null)과 연장을 반영한 실제 마감(마감 없는 과제는 null) */
  extendedUntil: string | null;
  dueAt: string | null;
};

/**
 * 템플릿별 엔트리 목록: 강좌의 현재 명단(활성 학생, 번호 순)에 엔트리를 붙이고, 엔트리 기준으로 명단에 없는 학생(이동·비활성)의 엔트리를 뒤에 더한다(결정 B).
 * 비활성 학생은 엔트리가 없으면 목록에 없다.
 */
export async function listTemplateEntries(teacherId: string, courseId: string, templateId: string): Promise<{ template: Pick<TeacherTemplateInfo, "id" | "title" | "mode" | "observation" | "published" | "archivedAt" | "readOnly"> & { dueAt: string | null }; entries: EntryListItem[] }> {
  const course = await loadOwnCourse(teacherId, courseId);
  const template = await db.sheetTemplate.findFirst({
    where: { id: templateId, courseId, course: { teacherId } },
    select: { id: true, title: true, mode: true, schemaJson: true, published: true, archivedAt: true, dueAt: true },
  });
  if (!template) throw templateNotFound();
  const observation = isObservationSheet(schemaOf(template));
  const [students, entries] = await Promise.all([
    db.student.findMany({ where: { courseId, status: "active", course: { teacherId } }, select: { id: true, number: true, name: true }, orderBy: { number: "asc" } }),
    db.sheetEntry.findMany({
      where: { templateId, template: { courseId, course: { teacherId } } },
      select: { id: true, studentId: true, status: true, version: true, score: true, lastSavedAt: true, submittedAt: true, gradedAt: true, student: { select: { number: true, name: true, courseId: true, status: true } } },
    }),
  ]);
  const byStudent = new Map(entries.map((e) => [e.studentId, e]));
  const extensions = await listExtensions(teacherId, courseId, templateId);
  const item = (s: { id: string; number: number; name: string | null }, e: (typeof entries)[number] | undefined, extra: { movedAway: boolean; inactive: boolean }): EntryListItem => {
    const status = e?.status ?? "empty";
    return {
      studentId: s.id,
      number: s.number,
      name: s.name,
      entryId: e?.id ?? null,
      status,
      label: statusLabel(template.mode, observation, status),
      version: e?.version ?? 0,
      score: e ? scoreOf(e) : null,
      lastSavedAt: iso(e?.lastSavedAt ?? null),
      submittedAt: iso(e?.submittedAt ?? null),
      gradedAt: iso(e?.gradedAt ?? null),
      ...extra,
      extendedUntil: iso(extensions.get(s.id) ?? null),
      dueAt: iso(effectiveDeadline({ dueAt: template.dueAt, extendedUntil: extensions.get(s.id) ?? null })),
    };
  };
  const roster = students.map((s) => item(s, byStudent.get(s.id), { movedAway: false, inactive: false }));
  const onRoster = new Set(students.map((s) => s.id));
  const others = entries
    .filter((e) => !onRoster.has(e.studentId))
    .sort((a, b) => a.student.number - b.student.number)
    .map((e) => item({ id: e.studentId, number: e.student.number, name: e.student.name }, e, { movedAway: e.student.courseId !== courseId, inactive: e.student.courseId === courseId }));
  return { template: { id: template.id, title: template.title, mode: template.mode, observation, published: template.published, archivedAt: iso(template.archivedAt), readOnly: course.schoolYear.readOnly, dueAt: iso(template.dueAt) }, entries: [...roster, ...others] };
}

// ---- 엔트리 만들기 ----

const entryExists = (current: TeacherEntry) => new HttpError(409, "이미 이 학생의 기록이 있습니다.", "entry_exists", undefined, { current });

/**
 * 엔트리가 없는 학생에게 empty 행을 만든다(teacherOnly 값·메모를 적어 두려는 교사용). 학생은 `{ id, courseId: 템플릿의 강좌, 활성 }`로 읽어 다른 강좌의 학생은 404다.
 * 트랜잭션 첫머리에 템플릿 행을 FOR KEY SHARE로 잠근 뒤(템플릿 수정·삭제와 직렬화, 잠금 순서 템플릿 → 엔트리, ADR 0022 3절) 검사하고 만든다. 이미 있으면 409 entry_exists와 current.
 */
export async function createTeacherEntry(teacherId: string, courseId: string, templateId: string, studentId: string, at: Date = now()): Promise<TeacherEntry> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const existing = async (client: Client) => {
    const found = await client.sheetEntry.findFirst({ where: { templateId, studentId, template: { courseId, course: { teacherId } } }, select: ENTRY_SELECT });
    return found ? toTeacherEntry(client, teacherId, found) : null;
  };
  try {
    return await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id FROM sheet_templates t JOIN courses c ON c.id = t.course_id
        WHERE t.id = ${templateId}::uuid AND t.course_id = ${courseId}::uuid AND c.teacher_id = ${teacherId}::uuid FOR KEY SHARE OF t`;
      if (locked.length !== 1) throw templateNotFound();
      const already = await existing(tx); // 이동·비활성 학생이어도 이미 기록이 있으면 409(그 기록을 열 수 있게)
      if (already) throw entryExists(already);
      const student = await tx.student.findFirst({ where: { id: studentId, courseId, status: "active", course: { teacherId } }, select: { id: true } });
      if (!student) throw studentNotFound();
      const created = await tx.sheetEntry.create({ data: { templateId, studentId, status: "empty", version: 1, createdAt: at, updatedAt: at }, select: { id: true } });
      return toTeacherEntry(tx, teacherId, await loadTeacherEntry(tx, teacherId, courseId, created.id));
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2002") {
        const already = await existing(db);
        if (already) throw entryExists(already);
      }
      if (error.code === "P2003") throw templateNotFound(); // 기다리는 동안 템플릿이 지워졌다
    }
    throw error;
  }
}
