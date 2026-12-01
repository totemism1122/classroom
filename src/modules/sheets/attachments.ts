import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { invalid } from "@/modules/courses/input";
import type { ServedFile } from "@/modules/files/serve";
import { commitTemp, newEntryStorageKey, pathForKey, removePath, removeStored } from "@/modules/files/storage";
import { receiveUpload, type UploadRestriction } from "@/modules/files/upload";
import { isValidRowId, resolveWritableColumn } from "./cells";
import { applyEntryChanges } from "./entry-changes";
import {
  assertEntryWritable,
  commitDataChange,
  dataOf,
  forbidden,
  loadOwnEntry,
  lockOwnEntry,
  locked,
  schemaOf,
  toView,
  type EntryRow,
  type EntryView,
  type Scope,
} from "./entries";
import { LIMITS, type SheetColumn } from "./types";

// 학생 첨부 서비스(이슈 109, ADR 0022 2·4절 '이슈 109' 판단). 학생 경로의 모든 조회에는 `studentId = session.studentId`를 건다(절대 규칙 2).
// 라우트의 순서는 가드 → 같은 사이트 → 기대 학생 헤더 → loadOwnEntry(소유자 조건 조회, 403) → isOpen(423) → 이 파일의 함수다.
// 이 파일의 쓰기 함수는 본문을 받은 뒤 트랜잭션 안에서 엔트리를 잠그고 상태를 다시 검사한다(본문을 받는 동안 제출이 끼어들 수 있다).

export type AttachmentView = { id: string; columnKey: string; rowId: string; name: string; mime: string; size: number; createdAt: string };

const toAttachmentView = (a: { id: string; columnKey: string; rowId: string; originalName: string; mime: string; size: number; createdAt: Date }): AttachmentView => ({
  id: a.id,
  columnKey: a.columnKey,
  rowId: a.rowId,
  name: a.originalName,
  mime: a.mime,
  size: a.size,
  createdAt: a.createdAt.toISOString(),
});

/** 사진만(png·jpeg·webp 5MiB). HEIC는 서버에 디코더가 없어 받지 않고 JPEG로 바꿔 올리도록 안내한다(ADR 0022 4절). */
const PHOTO_RESTRICTION: UploadRestriction = {
  kinds: ["image"],
  message: "사진은 JPEG·PNG·WebP만 올릴 수 있습니다. HEIC 사진이면 JPEG로 바꿔 올려 주세요.",
  contentMessage: "사진 파일이 아니거나 손상되었습니다. JPEG·PNG·WebP만 올릴 수 있습니다. HEIC 사진이면 JPEG로 바꿔 올려 주세요.",
};

/** 업로드 쿼리: 어느 칸(열 key·행 id)에 올리는 어떤 이름의 파일인지. */
export type AttachmentSlot = { column: string; row: string; name: string | null };

export function parseAttachmentSlot(url: URL): AttachmentSlot {
  const column = url.searchParams.get("column");
  const row = url.searchParams.get("row");
  if (!column || !row) throw invalid("column(열 key)과 row(행 id)가 필요합니다.");
  return { column, row, name: url.searchParams.get("name") };
}

/** 이 칸이 학생이 사진을 올릴 수 있는 image 열의 쓸 수 있는 행인지(400·403). 열을 돌려준다. */
function slotColumn(row: EntryRow, slot: AttachmentSlot): Extract<SheetColumn, { type: "image" }> {
  const schema = schemaOf(row.template);
  const resolved = resolveWritableColumn(schema, slot.column, "student");
  if (!resolved.ok) {
    if (resolved.status === 403) throw new HttpError(403, resolved.message, "teacher_only_column");
    throw invalid(resolved.message);
  }
  if (resolved.column.type !== "image") throw invalid(`"${resolved.column.label}" 열은 사진 열이 아닙니다.`);
  if (!isValidRowId(schema, slot.row)) throw invalid(`행 id가 올바르지 않습니다: ${slot.row}`);
  return resolved.column;
}

/** 제출·채점된 엔트리 403, 읽기 전용 학년도 409. */
function assertWritableEntry(row: EntryRow): void {
  if (row.status === "submitted" || row.status === "graded") throw locked();
  assertEntryWritable(row);
}

/** 그 칸의 첨부(셀에 붙지 못한 것 포함)가 maxCount 미만인지. */
async function assertRoom(client: Pick<Prisma.TransactionClient, "entryAttachment">, scope: Scope, entryId: string, slot: AttachmentSlot, column: Extract<SheetColumn, { type: "image" }>): Promise<void> {
  const max = column.maxCount ?? LIMITS.imageDefaultMaxCount;
  const count = await client.entryAttachment.count({ where: { entryId, studentId: scope.studentId, columnKey: slot.column, rowId: slot.row } });
  if (count >= max) throw new HttpError(409, `사진은 이 칸에 ${max}장까지 올릴 수 있습니다.`, "attachment_limit");
}

/**
 * 사진 한 장을 올린다(POST). `entry`는 라우트가 소유자 조건으로 읽은 엔트리다. 순서: 열·행 400 → 제출 뒤 403 → 읽기 전용 409 → 칸 한도 409 → 본문(413·415·400)
 * → 서버가 만든 키로 확정 → 트랜잭션(엔트리 잠금, 상태·한도 다시 검사)에서 행 INSERT. 어느 단계에서 실패해도 임시·확정 파일을 남기지 않는다.
 * 셀 값은 바꾸지 않는다: 화면이 응답의 id를 일반 셀 변경으로 보낸다.
 */
export async function addAttachment(scope: Scope, entry: EntryRow, slot: AttachmentSlot, req: Request): Promise<AttachmentView> {
  const column = slotColumn(entry, slot);
  assertWritableEntry(entry);
  await assertRoom(db, scope, entry.id, slot, column);

  const received = await receiveUpload(req, slot.name, PHOTO_RESTRICTION);
  try {
    const storageKey = newEntryStorageKey();
    try {
      await commitTemp(received.tempPath, storageKey);
      const created = await db.$transaction(async (tx) => {
        await lockOwnEntry(tx, scope, entry.id);
        const fresh = await loadOwnEntry(scope.studentId, scope.courseId, entry.id, tx);
        const freshColumn = slotColumn(fresh, slot);
        assertWritableEntry(fresh);
        await assertRoom(tx, scope, entry.id, slot, freshColumn);
        return tx.entryAttachment.create({
          data: {
            entryId: entry.id,
            studentId: scope.studentId,
            columnKey: slot.column,
            rowId: slot.row,
            storageKey,
            originalName: received.name,
            mime: received.format.mime,
            size: received.size,
            sha256: received.sha256,
          },
        });
      });
      return toAttachmentView(created);
    } catch (error) {
      await removePath(pathForKey(storageKey)); // 확정했다면 행 없는 파일이 되므로 지운다
      throw error;
    }
  } finally {
    await removePath(received.tempPath); // 확정됐으면 이미 없다
  }
}

const idsAt = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * 첨부 한 개를 지운다(DELETE). 셀이 그 첨부를 가리키면 같은 트랜잭션에서 셀 값에서도 빼고(값이 비면 셀을 지움) version을 올린다.
 * 가리키지 않으면 행만 지우고 version은 그대로다. 파일은 커밋 뒤에 지운다. 내 엔트리의 내 첨부가 아니면 403.
 */
export async function deleteAttachment(scope: Scope, entryId: string, attachmentId: string, at: Date = new Date()): Promise<EntryView> {
  const files: string[] = [];
  const view = await db.$transaction(async (tx) => {
    await lockOwnEntry(tx, scope, entryId);
    const row = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
    assertWritableEntry(row);
    const attachment = await tx.entryAttachment.findFirst({ where: { id: attachmentId, entryId, studentId: scope.studentId }, select: { id: true, storageKey: true, columnKey: true, rowId: true } });
    if (!attachment) throw forbidden();

    const cell = dataOf(row).rows?.find((r) => r.id === attachment.rowId)?.cells[attachment.columnKey];
    const ids = idsAt(cell);
    await tx.entryAttachment.delete({ where: { id: attachment.id } });
    files.push(attachment.storageKey);
    if (!ids.includes(attachment.id)) return toView(tx, scope.studentId, row);
    const rest = ids.filter((id) => id !== attachment.id);
    const next = applyEntryChanges(schemaOf(row.template), dataOf(row), {
      cells: [{ rowId: attachment.rowId, key: attachment.columnKey, value: rest.length > 0 ? rest : null }],
      rows: { add: [], remove: [], order: [] },
    });
    return commitDataChange(tx, scope, row, next, at);
  });
  await removeStored(files);
  return view;
}

const FILE_SELECT = { storageKey: true, mime: true, originalName: true } as const;
const served = (a: { storageKey: string; mime: string; originalName: string }): ServedFile => ({ storageKey: a.storageKey, mime: a.mime, name: a.originalName });

/** 학생: 내 엔트리의 내 첨부만(헤더 없는 GET이라 권한은 세션이 정한다). 아니면 같은 403. */
export async function findStudentAttachment(scope: Scope, entryId: string, attachmentId: string): Promise<ServedFile> {
  await loadOwnEntry(scope.studentId, scope.courseId, entryId);
  const attachment = await db.entryAttachment.findFirst({ where: { id: attachmentId, entryId, studentId: scope.studentId }, select: FILE_SELECT });
  if (!attachment) throw forbidden();
  return served(attachment);
}

/** 교사: 내 강좌 엔트리의 첨부만(`template: { courseId, course: { teacherId } }`). owner도 마찬가지. 아니면 같은 403. */
export async function findTeacherAttachment(teacherId: string, courseId: string, entryId: string, attachmentId: string): Promise<ServedFile> {
  const attachment = await db.entryAttachment.findFirst({
    where: { id: attachmentId, entryId, entry: { template: { courseId, course: { teacherId } } } },
    select: FILE_SELECT,
  });
  if (!attachment) throw forbidden();
  return served(attachment);
}
