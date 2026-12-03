import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { invalid } from "@/modules/courses/input";
import { canonical } from "./canonical";
import { isObservationSheet, isValidRowId, resolveWritableColumn, validateCellValue } from "./cells";
import { assertEntryWritable, dataOf, schemaOf, snapshot } from "./entries";
import type { CellChange } from "./entry-changes";
import { jsonbTextBytes } from "./schema";
import { loadTeacherEntry, lockTeacherEntry, ownedEntry, scoreOf, teacherOf, toTeacherEntry, type TeacherEntry, type TeacherEntryRow } from "./teacher-entries";
import type { TeacherChanges } from "./teacher-input";
import type { TeacherData, TemplateSchema } from "./types";
import { now } from "@/lib/time";

// 교사 쓰기(이슈 111, ADR 0022 2·3절). 교사 경로는 teacher_json·score만 갱신한다(절대 규칙 4: 학생 열은 403). isOpen은 부르지 않는다(5절).
// 검사 순서(3절): 소유자 조건 조회 403 → 형식 400 → 학생 열 403 → 읽기 전용 409 → 버전 409. 모든 쓰기는 엔트리 행을 FOR UPDATE로 잠근 트랜잭션 안이다.

const TEACHER_JSON_MAX_BYTES = 256 * 1024;

const versionConflict = (current: TeacherEntry) => new HttpError(409, "다른 곳에서 바뀌었습니다. 최신 내용 위에 다시 저장합니다.", "version_conflict", undefined, { current });

/** 이 행에 쓸 수 있는가: 고정 행은 r1…rN(isValidRowId), 가변 행은 엔트리에 있는 행이거나 이미 교사 값·메모가 있는 행이다. */
export function isKnownRow(schema: TemplateSchema, data: { rows?: { id: string }[] }, teacher: TeacherData, rowId: string, noteRows: ReadonlySet<string> = new Set()): boolean {
  if (!isValidRowId(schema, rowId)) return false;
  if (schema.rowMode === "fixed") return true;
  return (data.rows ?? []).some((r) => r.id === rowId) || Object.hasOwn(teacher.cells ?? {}, rowId) || noteRows.has(rowId);
}

/** 3절 ④⑤: 형식(행 id·열·값)을 모두 보고(400) 그다음 학생 열이면 403을 던진다. 값은 유형별로 정규화해서 돌려준다. */
function checkTeacherCells(row: TeacherEntryRow, noteRows: ReadonlySet<string>, cells: CellChange[]): CellChange[] {
  const schema = schemaOf(row.template);
  let studentColumn: string | undefined;
  const checked = cells.map((cell): CellChange => {
    if (!isKnownRow(schema, dataOf(row), teacherOf(row), cell.rowId, noteRows)) throw invalid(`행을 찾을 수 없습니다: ${cell.rowId}`);
    const column = resolveWritableColumn(schema, cell.key, "teacher");
    if (!column.ok) {
      if (column.status === 403) {
        studentColumn ??= column.message;
        return cell; // 다른 400이 더 있는지 끝까지 본 뒤에 403으로 답한다(형식이 먼저)
      }
      throw invalid(column.message);
    }
    const value = validateCellValue(column.column, cell.value);
    if (!value.ok) throw invalid(value.message);
    return { ...cell, value: value.value };
  });
  if (studentColumn !== undefined) throw new HttpError(403, studentColumn, "student_column");
  return checked;
}

/** teacher_json에 셀 변경을 적용한다(null은 지움, 비는 행은 뺀다). */
function applyTeacherCells(teacher: TeacherData, cells: CellChange[]): { cells: Record<string, Record<string, unknown>> } {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [rowId, values] of Object.entries(teacher.cells ?? {})) out[rowId] = { ...values };
  for (const { rowId, key, value } of cells) {
    const values = out[rowId] ?? {};
    if (value === null) delete values[key];
    else values[key] = value;
    if (Object.keys(values).length === 0) delete out[rowId];
    else out[rowId] = values;
  }
  return { cells: out };
}

/**
 * 교사 쓰기(PATCH): teacherOnly 셀과 엔트리 총점. 내용이 바뀌면 version을 1 올린다(같은 값 재전송은 올리지 않는다). 채점 뒤(graded)의 쓰기는 regrade 스냅숏을 남긴다(결정 S).
 * 상태는 그대로다(결정 A·I). 관찰기록 표의 empty만 draft가 되고 last_saved_at을 채운다(결정 H).
 */
export async function saveTeacherChanges(teacherId: string, courseId: string, entryId: string, expected: number, changes: TeacherChanges, at: Date = now()): Promise<TeacherEntry> {
  return db.$transaction(async (tx) => {
    await lockTeacherEntry(tx, teacherId, courseId, entryId);
    const row = await loadTeacherEntry(tx, teacherId, courseId, entryId);
    const schema = schemaOf(row.template);

    const noteRows = new Set((await tx.cellNote.findMany({ where: { entryId, studentId: row.studentId }, select: { rowId: true } })).map((n) => n.rowId)); // 메모만 남은 지운 행도 쓸 수 있다
    const cells = checkTeacherCells(row, noteRows, changes.cells); // ④ 400, ⑤ 403
    assertEntryWritable(row); // ⑦
    if (row.version !== expected) throw versionConflict(await toTeacherEntry(tx, teacherId, row)); // ⑧

    const before = teacherOf(row);
    const next = applyTeacherCells(before, cells);
    if (jsonbTextBytes(next) > TEACHER_JSON_MAX_BYTES) throw new HttpError(413, "교사 입력의 크기가 한도를 넘었습니다.", "entry_too_large");
    const cellsChanged = canonical(next) !== canonical({ cells: before.cells ?? {} });
    const scoreChanged = changes.score !== undefined && changes.score !== scoreOf(row);
    if (!cellsChanged && !scoreChanged) return toTeacherEntry(tx, teacherId, row);

    const startsRecord = row.status === "empty" && isObservationSheet(schema); // 결정 H: 관찰기록 표는 값을 쓰면 draft
    const done = await tx.sheetEntry.updateMany({
      where: { ...ownedEntry(teacherId, courseId, entryId), version: row.version },
      data: {
        ...(cellsChanged ? { teacherJson: next as Prisma.InputJsonObject } : {}),
        ...(scoreChanged ? { score: changes.score } : {}),
        ...(startsRecord ? { status: "draft" as const, lastSavedAt: at } : {}),
        version: { increment: 1 },
        updatedAt: at,
      },
    });
    if (done.count !== 1) throw versionConflict(await toTeacherEntry(tx, teacherId, row));
    const saved = await loadTeacherEntry(tx, teacherId, courseId, entryId);
    if (row.status === "graded") await snapshot(tx, saved.studentId, saved, "regrade", at); // 결정 S: 채점 뒤 고칠 때마다
    return toTeacherEntry(tx, teacherId, saved);
  });
}

const notGradable = (message: string) => new HttpError(409, message, "not_gradable");

/**
 * 채점 완료: submitted → graded만(결정 I). 관찰기록 표는 empty·draft에서도 바로 graded이고 last_saved_at·submitted_at·graded_at을 같은 시각으로 채운다(결정 H).
 * `expected`가 있으면 그 버전과 같을 때만 한다(없으면 서버의 현재 내용을 확정한다). `grade` 스냅숏(결정 S)과 audit `sheet.grade`를 남긴다.
 */
export async function gradeEntry(teacherId: string, courseId: string, entryId: string, expected: number | null, at: Date = now()): Promise<TeacherEntry> {
  return db.$transaction(async (tx) => {
    await lockTeacherEntry(tx, teacherId, courseId, entryId);
    const row = await loadTeacherEntry(tx, teacherId, courseId, entryId);
    const observation = isObservationSheet(schemaOf(row.template));
    assertEntryWritable(row);
    if (row.status === "graded") throw notGradable("이미 채점이 끝난 기록입니다.");
    if (row.status !== "submitted" && !(observation && (row.status === "empty" || row.status === "draft"))) {
      throw notGradable(row.template.mode === "portfolio" ? "포트폴리오는 제출이 없어 채점 완료로 바꿀 수 없습니다." : "학생이 제출한 기록만 채점 완료로 바꿀 수 있습니다.");
    }
    if (expected !== null && row.version !== expected) throw versionConflict(await toTeacherEntry(tx, teacherId, row));

    const done = await tx.sheetEntry.updateMany({
      where: { ...ownedEntry(teacherId, courseId, entryId), version: row.version },
      data: { status: "graded", gradedAt: at, ...(observation ? { lastSavedAt: at, submittedAt: at } : {}), version: { increment: 1 }, updatedAt: at },
    });
    if (done.count !== 1) throw versionConflict(await toTeacherEntry(tx, teacherId, row));
    const saved = await loadTeacherEntry(tx, teacherId, courseId, entryId);
    await snapshot(tx, saved.studentId, saved, "grade", at); // 결정 S
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "sheet.grade", target: entryId, meta: { templateId: row.templateId, studentNumber: row.student.number } }, tx);
    return toTeacherEntry(tx, teacherId, saved);
  });
}
