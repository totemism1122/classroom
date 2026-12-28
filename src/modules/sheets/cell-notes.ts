import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { invalid } from "@/modules/courses/input";
import { resolveWritableColumn } from "./cells";
import { assertEntryWritable, dataOf, forbidden, schemaOf } from "./entries";
import { loadTeacherEntry, ownedEntry, teacherOf, type TeacherNoteView } from "./teacher-entries";
import { isKnownRow } from "./teacher-writes";
import { now } from "@/lib/time";

// 셀 메모(이슈 111, ADR 0022 1·2절 '이슈 111' 판단). 교사가 학생 열(teacherOnly 아님)에만 단다. 모든 조회는 소유자 조건 `entry: { template: { courseId, course: { teacherId } } }`를 건다.
// 메모는 별도 표라 엔트리 version을 올리지 않고 audit도 남기지 않는다. 학생에게는 결정 D로 거른 뒤에만 보인다(entries.ts). 읽기 전용 학년도의 쓰기는 409다.

type Note = { id: string; rowId: string; columnKey: string; body: string; updatedAt: Date };
const toView = (n: Note): TeacherNoteView => ({ id: n.id, rowId: n.rowId, key: n.columnKey, body: n.body, updatedAt: n.updatedAt.toISOString() });
const NOTE_SELECT = { id: true, rowId: true, columnKey: true, body: true, updatedAt: true } satisfies Prisma.CellNoteSelect;

/** 메모를 쓰기 전 검사: 엔트리가 내 것(403), 열은 학생 열(400), 행은 이 엔트리의 행(400), 읽기 전용이 아님(409). */
async function loadNoteTarget(tx: Prisma.TransactionClient, teacherId: string, courseId: string, entryId: string, rowId: string, key: string) {
  const row = await loadTeacherEntry(tx, teacherId, courseId, entryId);
  const schema = schemaOf(row.template);
  const column = resolveWritableColumn(schema, key, "student");
  if (!column.ok) throw invalid(column.code === "teacher_only_column" ? `"${key}" 열은 교사 전용 열이라 메모를 달 수 없습니다.` : column.message);
  const noteRows = new Set((await tx.cellNote.findMany({ where: { entryId, studentId: row.studentId, rowId }, select: { rowId: true } })).map((n) => n.rowId));
  if (!isKnownRow(schema, dataOf(row), teacherOf(row), rowId, noteRows)) throw invalid(`행을 찾을 수 없습니다: ${rowId}`);
  assertEntryWritable(row);
  return row;
}

/** 셀 메모 쓰기: 셀당 하나라 upsert다. 없으면 만들고(created) 있으면 본문을 바꾼다. */
export async function saveNote(teacherId: string, courseId: string, entryId: string, input: { rowId: string; key: string; body: string }, at: Date = now()): Promise<{ note: TeacherNoteView; created: boolean }> {
  return db.$transaction(async (tx) => {
    const row = await loadNoteTarget(tx, teacherId, courseId, entryId, input.rowId, input.key);
    const where = { entryId_rowId_columnKey: { entryId, rowId: input.rowId, columnKey: input.key } };
    const existing = await tx.cellNote.findUnique({ where, select: { id: true } });
    const note = await tx.cellNote.upsert({
      where,
      create: { entryId, studentId: row.studentId, teacherId, rowId: input.rowId, columnKey: input.key, body: input.body, createdAt: at, updatedAt: at },
      update: { teacherId, body: input.body, updatedAt: at },
      select: NOTE_SELECT,
    });
    return { note: toView(note), created: existing === null };
  });
}

/** 이 엔트리의 메모만(없거나 남의 것은 403). 쓰기 전에 읽기 전용 학년도 409를 본다. */
async function loadOwnNote(tx: Prisma.TransactionClient, teacherId: string, courseId: string, entryId: string, noteId: string) {
  const row = await loadTeacherEntry(tx, teacherId, courseId, entryId);
  const note = await tx.cellNote.findFirst({ where: { id: noteId, entryId, studentId: row.studentId, entry: ownedEntry(teacherId, courseId, entryId) }, select: NOTE_SELECT });
  if (!note) throw forbidden();
  if (!resolveWritableColumn(schemaOf(row.template), note.columnKey, "student").ok) throw invalid("삭제되었거나 교사 전용인 열의 메모는 고칠 수 없습니다.");
  assertEntryWritable(row);
  return { row, note };
}

export async function updateNote(teacherId: string, courseId: string, entryId: string, noteId: string, body: string, at: Date = now()): Promise<TeacherNoteView> {
  return db.$transaction(async (tx) => {
    const { row } = await loadOwnNote(tx, teacherId, courseId, entryId, noteId);
    const saved = await tx.cellNote.update({ where: { id: noteId, entryId, studentId: row.studentId }, data: { teacherId, body, updatedAt: at }, select: NOTE_SELECT });
    return toView(saved);
  });
}

export async function deleteNote(teacherId: string, courseId: string, entryId: string, noteId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const { row } = await loadOwnNote(tx, teacherId, courseId, entryId, noteId);
    await tx.cellNote.deleteMany({ where: { id: noteId, entryId, studentId: row.studentId } });
  });
}
