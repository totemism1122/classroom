import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { loadDeadline } from "@/modules/access/deadlines";
import type { Deadline } from "@/modules/access/rules";
import { bump, checkLocked, studentLimitTarget, type LimitRule } from "@/modules/auth/rate-limit";
import { invalid } from "@/modules/courses/input";
import type { ServedFile } from "@/modules/files/serve";
import { commitTemp, newEntryStorageKey, pathForKey, removePath, removeStored } from "@/modules/files/storage";
import { receivePhoto, type ReceivedUpload, type UploadRestriction } from "@/modules/files/upload";
import { idsOf, preservedAttachmentIds, referencedAttachmentIds } from "./attachment-cells";
import { isValidRowId, resolveWritableColumn } from "./cells";
import { applyEntryChanges } from "./entry-changes";
import {
  assertBeforeDeadline,
  assertEntryWritable,
  commitDataChange,
  dataOf,
  forbidden,
  loadOwnEntry,
  loadWritableTemplate,
  lockOwnEntry,
  locked,
  schemaOf,
  toView,
  type EntryRow,
  type EntryView,
  type Scope,
} from "./entries";
import { LIMITS, type SheetColumn, type SheetMode, type TemplateSchema } from "./types";
import { now } from "@/lib/time";

// 학생 첨부 서비스(이슈 109, ADR 0022 2절 '이슈 109' 판단). 학생 경로의 모든 조회에는 `studentId = session.studentId`를 건다(절대 규칙 2).
// 라우트의 순서는 가드 → 같은 사이트 → 기대 학생 헤더 → loadOwnEntry/loadWritableTemplate(소유자 조건 조회, 403) → isOpen(423) → 이 파일의 함수다.
// 쓰기 함수는 본문을 받은 뒤 트랜잭션 안에서 엔트리를 잠그고 상태·행·한도를 다시 검사한다(본문을 받는 동안 제출·다른 업로드가 끼어들 수 있다).

export type AttachmentView = { id: string; columnKey: string; rowId: string; name: string; mime: string; size: number; createdAt: string };

type AttachmentRow = { id: string; columnKey: string; rowId: string; originalName: string; mime: string; size: number; createdAt: Date };
const toAttachmentView = (a: AttachmentRow): AttachmentView => ({ id: a.id, columnKey: a.columnKey, rowId: a.rowId, name: a.originalName, mime: a.mime, size: a.size, createdAt: a.createdAt.toISOString() });

/** 학생당 첨부 총량(사용자 결정 R): 보존된 제출본 사진을 포함한 모든 entry_attachments.size의 합. */
export const STUDENT_QUOTA_BYTES = 100 * 1024 * 1024;
/** 학생당 분당 업로드(사용자 결정 R). */
export const UPLOADS_PER_MINUTE = 20;
export const UPLOAD_RULE: LimitRule = { max: UPLOADS_PER_MINUTE, windowMs: 60_000, lockMs: 60_000 };
/** 학생당 동시에 받는 사진 수(ADR 0031). 사진은 메모리에 받으므로 느린 요청이 쌓이지 않게 묶는다. 화면은 한 장씩 올린다. */
export const UPLOADS_IN_FLIGHT = 4;
/** 모든 학생을 합친 상한(ADR 0031). 30명 학급이 한 장씩 올리는 것은 걸리지 않는다. */
export const UPLOADS_IN_FLIGHT_TOTAL = 40;
const inFlight = new Map<string, number>(); // app 프로세스 1개 전제(ADR 0024)
let inFlightTotal = 0;
/** 엔트리당 '셀에 안 붙고 제출본도 가리키지 않는' 첨부 상한. 넘으면 10분 지난 것을 지워 자리를 비운다. */
export const PENDING_MAX = 20;
export const PENDING_STALE_MS = 10 * 60_000;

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

type ImageColumn = Extract<SheetColumn, { type: "image" }>;

/** 이 칸이 학생이 사진을 올릴 수 있는 image 열의 쓸 수 있는 행인지(400·403). 열을 돌려준다. */
function slotColumn(schema: TemplateSchema, slot: AttachmentSlot): ImageColumn {
  const resolved = resolveWritableColumn(schema, slot.column, "student");
  if (!resolved.ok) {
    if (resolved.status === 403) throw new HttpError(403, resolved.message, "teacher_only_column");
    throw invalid(resolved.message);
  }
  if (resolved.column.type !== "image") throw invalid(`"${resolved.column.label}" 열은 사진 열이 아닙니다.`);
  if (!isValidRowId(schema, slot.row)) throw invalid(`행 id가 올바르지 않습니다: ${slot.row}`);
  return resolved.column;
}

/** 가변 행은 그 행이 엔트리에 있어야 올릴 수 있다(없는 행 id로 끝없이 올리지 못하게). 고정 행은 r1…rN뿐이라 상한이 있다. */
function assertRowSaved(schema: TemplateSchema, data: { rows?: { id: string }[] }, slot: AttachmentSlot): void {
  if (schema.rowMode === "growable" && !(data.rows ?? []).some((r) => r.id === slot.row)) {
    throw new HttpError(400, "이 행이 아직 저장되지 않았습니다. 저장된 뒤에 다시 올려 주세요.", "row_not_saved");
  }
}

/** 제출·채점된 엔트리 403, 과제 마감 423, 읽기 전용 학년도 409. */
function assertWritableEntry(row: EntryRow, deadline: Deadline, at: Date): void {
  if (row.status === "submitted" || row.status === "graded") throw locked();
  assertBeforeDeadline(deadline, at);
  assertEntryWritable(row);
}

const cellCount = (data: { rows?: { id: string; cells: Record<string, unknown> }[] }, slot: AttachmentSlot) =>
  idsOf((data.rows ?? []).find((r) => r.id === slot.row)?.cells[slot.column]).length;

const limitReached = (max: number) => new HttpError(409, `사진은 이 칸에 ${max}장까지 올릴 수 있습니다.`, "attachment_limit");
const quotaExceeded = () => new HttpError(409, "사진을 더 올릴 공간이 없습니다. 선생님께 알려 주세요.", "storage_quota");

async function usedBytes(client: Pick<Prisma.TransactionClient, "entryAttachment">, studentId: string): Promise<number> {
  const total = await client.entryAttachment.aggregate({ where: { studentId }, _sum: { size: true } });
  return total._sum.size ?? 0;
}

/** 학생당 분당 한도에서 한 건을 센다(문항 열람과 같은 bump 패턴). 넘으면 429와 기다릴 초(Retry-After). */
async function takeUpload(studentId: string, at: Date): Promise<void> {
  const target = studentLimitTarget("student:attachment-upload", studentId, UPLOAD_RULE, "attachment-upload");
  const [used] = await bump([target], at);
  if (used.failCount <= UPLOAD_RULE.max) return;
  const wait = await checkLocked([target], at);
  throw new HttpError(429, "잠시 뒤에 다시 올려 주세요.", "too_many_uploads", { "Retry-After": String(wait?.retryAfterSeconds ?? UPLOAD_RULE.lockMs / 1000) });
}

/** 본문을 받기 전의 상한 검사: 분당 한도, 총량(Content-Length가 있으면 그 값까지). */
async function admitUpload(studentId: string, req: Request): Promise<void> {
  await takeUpload(studentId, now());
  const declared = Number(req.headers.get("content-length"));
  if ((await usedBytes(db, studentId)) + (Number.isFinite(declared) ? declared : 0) > STUDENT_QUOTA_BYTES) throw quotaExceeded();
}

type Placed = { attachment: AttachmentRow; removedKeys: string[] };

/**
 * 트랜잭션 안: 엔트리를 잠그고 상태·행·총량·칸 한도·셀에 안 붙은 첨부 상한을 검사해 INSERT한다.
 * 칸 한도는 셀이 가리키는 첨부 수로 센다(셀에 안 붙은 업로드는 세지 않는다). 안 붙은 첨부가 상한이면 10분 지난 것을 지워 자리를 비운다(파일은 호출자가 커밋 뒤에 지운다).
 */
async function placeAttachment(tx: Prisma.TransactionClient, scope: Scope, entryId: string, slot: AttachmentSlot, received: ReceivedUpload, storageKey: string): Promise<Placed> {
  const deadline = await lockOwnEntry(tx, scope, entryId);
  const at = now();
  const row = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
  const schema = schemaOf(row.template);
  const column = slotColumn(schema, slot);
  const data = dataOf(row);
  assertRowSaved(schema, data, slot);
  assertWritableEntry(row, deadline, at);
  // 총량은 학생의 모든 엔트리에 걸치므로 엔트리 잠금만으로는 다른 엔트리의 동시 업로드와 함께 통과한다: 학생 단위 advisory 잠금 아래에서 다시 센다(순서 엔트리 → 학생).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attachment-quota:${scope.studentId}`}))`;
  if ((await usedBytes(tx, scope.studentId)) + received.size > STUDENT_QUOTA_BYTES) throw quotaExceeded();
  const max = column.maxCount ?? LIMITS.imageDefaultMaxCount;
  if (cellCount(data, slot) >= max) throw limitReached(max);

  const [all, preserved] = await Promise.all([
    tx.entryAttachment.findMany({ where: { entryId, studentId: scope.studentId }, select: { id: true, storageKey: true, createdAt: true } }),
    preservedAttachmentIds(tx, scope.studentId, entryId),
  ]);
  const inCells = referencedAttachmentIds(schema, data);
  let pending = all.filter((a) => !inCells.has(a.id) && !preserved.has(a.id));
  const removedKeys: string[] = [];
  if (pending.length >= PENDING_MAX) {
    const stale = pending.filter((a) => at.getTime() - a.createdAt.getTime() >= PENDING_STALE_MS);
    if (stale.length > 0) {
      await tx.entryAttachment.deleteMany({ where: { id: { in: stale.map((a) => a.id) }, entryId, studentId: scope.studentId } });
      removedKeys.push(...stale.map((a) => a.storageKey));
      pending = pending.filter((a) => !stale.includes(a));
    }
    if (pending.length >= PENDING_MAX) throw new HttpError(409, "아직 저장되지 않은 사진이 많습니다. 잠시 뒤에 다시 올려 주세요.", "attachment_pending_limit");
  }
  const attachment = await tx.entryAttachment.create({
    data: {
      entryId,
      studentId: scope.studentId,
      columnKey: slot.column,
      rowId: slot.row,
      storageKey,
      originalName: received.name,
      mime: received.format.mime,
      size: received.size,
      sha256: received.sha256,
      createdAt: at, // 위의 PENDING_STALE_MS 비교가 now()와 같은 시계를 보도록 DB 기본값에 맡기지 않는다(ADR 0025 2절)
    },
  });
  return { attachment, removedKeys };
}

const retryLater = (code: "too_many_uploads" | "upload_busy") => new HttpError(429, "잠시 뒤에 다시 올려 주세요.", code, { "Retry-After": "5" });

/**
 * 동시 수신 자리(학생당 → 전체)를 잡은 뒤 본문 전 검사(분당 한도·총량)를 하고 사진을 받는다. 자리 거절은 분당 횟수에 세지 않는다.
 * 전체 자리가 없으면 `upload_busy`(화면이 스스로 다시 시도)다. 두 검사와 자리 잡기는 `await` 없이 이어져야 상한을 넘거나 한 학생이 전체 자리를 차지하지 못한다.
 */
async function receiveInSlot(studentId: string, req: Request, slot: AttachmentSlot): Promise<ReceivedUpload> {
  const mine = inFlight.get(studentId) ?? 0;
  if (mine >= UPLOADS_IN_FLIGHT) throw retryLater("too_many_uploads");
  if (inFlightTotal >= UPLOADS_IN_FLIGHT_TOTAL) throw retryLater("upload_busy");
  inFlight.set(studentId, mine + 1);
  inFlightTotal++;
  try {
    await admitUpload(studentId, req);
    return await receivePhoto(req, slot.name, PHOTO_RESTRICTION);
  } finally {
    inFlightTotal--;
    const left = inFlight.get(studentId)! - 1;
    if (left > 0) inFlight.set(studentId, left);
    else inFlight.delete(studentId);
  }
}

/** 본문을 받아 서버가 만든 키로 확정하고 `place`가 행을 만든다. 어느 단계에서 실패해도 임시·확정 파일을 남기지 않고, 성공하면 지워진 첨부의 파일을 커밋 뒤에 지운다. */
async function receiveAndPlace<T>(studentId: string, req: Request, slot: AttachmentSlot, place: (received: ReceivedUpload, storageKey: string) => Promise<{ placed: Placed; result: T }>): Promise<T> {
  const received = await receiveInSlot(studentId, req, slot);
  try {
    const storageKey = newEntryStorageKey();
    try {
      await commitTemp(received.tempPath, storageKey);
      const { placed, result } = await place(received, storageKey);
      await removeStored(placed.removedKeys);
      return result;
    } catch (error) {
      await removePath(pathForKey(storageKey)); // 확정했다면 행 없는 파일이 되므로 지운다
      throw error;
    }
  } finally {
    await removePath(received.tempPath); // 확정됐으면 이미 없다
  }
}

/**
 * 사진 한 장을 올린다(POST 엔트리 경로). `entry`는 라우트가 소유자 조건으로 읽은 엔트리다.
 * 순서: 열·행 400 → 제출 뒤 403 → 마감 423 → 읽기 전용 409 → 칸 한도 409 → 동시 수신 429 → 분당 429 → 총량 409 → 본문(408·413·415·400) → 트랜잭션 재검사 → INSERT. 셀 값은 바꾸지 않는다.
 */
export async function addAttachment(scope: Scope, entry: EntryRow, slot: AttachmentSlot, req: Request): Promise<AttachmentView> {
  const schema = schemaOf(entry.template);
  const column = slotColumn(schema, slot);
  assertRowSaved(schema, dataOf(entry), slot);
  // 본문을 받기 전에도 한 번 본다(받고 거부하거나 분당 한도를 쓰지 않게). 확정 판정은 트랜잭션 안이다.
  assertWritableEntry(entry, await loadDeadline(db, scope.courseId, scope.studentId, entry.templateId), now());
  const max = column.maxCount ?? LIMITS.imageDefaultMaxCount;
  if (cellCount(dataOf(entry), slot) >= max) throw limitReached(max);
  return receiveAndPlace(scope.studentId, req, slot, async (received, storageKey) => {
    const placed = await db.$transaction((tx) => placeAttachment(tx, scope, entry.id, slot, received, storageKey));
    return { placed, result: toAttachmentView(placed.attachment) };
  });
}

type FirstTemplate = { id: string; mode: SheetMode; schemaJson: unknown };

/**
 * 엔트리가 아직 없는 학생의 첫 사진(POST 템플릿 경로). 형식 검사를 통과한 뒤에만 같은 트랜잭션에서 엔트리(draft, version 1, 빈 행)를 만들고 첨부를 붙인다:
 * 업로드가 실패하면 빈 엔트리가 남지 않는다. 템플릿 행을 FOR KEY SHARE로 잠근 뒤 검사한다(첫 저장의 잠금 규칙, 순서 템플릿 → 엔트리).
 * 가변 행은 엔트리가 없으면 행도 없으므로 400 row_not_saved다(화면이 행 추가를 먼저 저장한다). 동시에 엔트리가 만들어졌으면 그 엔트리에 붙인다.
 */
export async function addFirstAttachment(scope: Scope, template: FirstTemplate, slot: AttachmentSlot, req: Request): Promise<{ attachment: AttachmentView; entry: EntryView }> {
  const schema = schemaOf(template);
  slotColumn(schema, slot);
  assertRowSaved(schema, {}, slot);
  assertBeforeDeadline(await loadDeadline(db, scope.courseId, scope.studentId, template.id), now());
  const course = await db.course.findFirstOrThrow({ where: { id: scope.courseId }, select: { schoolYear: { select: { readOnly: true } } } });
  assertEntryWritable({ template: { course } });

  return receiveAndPlace(scope.studentId, req, slot, async (received, storageKey) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const at = now();
        const done = await db.$transaction(async (tx) => {
          const keyed = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_templates WHERE id = ${template.id}::uuid AND course_id = ${scope.courseId}::uuid FOR KEY SHARE`;
          if (keyed.length !== 1) throw forbidden();
          const fresh = await loadWritableTemplate(scope.courseId, template.id, tx);
          if (fresh.mode !== template.mode) throw new HttpError(409, "템플릿이 바뀌었습니다. 새로 고친 뒤 다시 올리세요.", "template_stale");
          const freshSchema = schemaOf(fresh);
          slotColumn(freshSchema, slot);
          assertRowSaved(freshSchema, {}, slot);
          const freshCourse = await tx.course.findFirstOrThrow({ where: { id: scope.courseId }, select: { schoolYear: { select: { readOnly: true } } } });
          assertEntryWritable({ template: { course: freshCourse } });
          let entry = await tx.sheetEntry.findFirst({ where: { templateId: template.id, studentId: scope.studentId, template: { courseId: scope.courseId } }, select: { id: true } });
          entry ??= await tx.sheetEntry.create({
            data: { templateId: template.id, studentId: scope.studentId, dataJson: { rows: [] }, status: "draft", version: 1, lastSavedAt: at, createdAt: at, updatedAt: at },
            select: { id: true },
          });
          const placed = await placeAttachment(tx, scope, entry.id, slot, received, storageKey);
          return { placed, entry: await toView(tx, scope.studentId, await loadOwnEntry(scope.studentId, scope.courseId, entry.id, tx)) };
        });
        return { placed: done.placed, result: { attachment: toAttachmentView(done.placed.attachment), entry: done.entry } };
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          if (error.code === "P2002" && attempt === 0) continue; // 같은 학생의 동시 첫 저장: 이번에는 만들어진 엔트리를 찾아 붙인다
          if (error.code === "P2003") throw forbidden(); // 기다리는 동안 템플릿이 지워졌다
        }
        throw error;
      }
    }
  });
}

/**
 * 첨부 한 개를 지운다(DELETE). 셀이 그 첨부를 가리키면 같은 트랜잭션에서 셀 값에서도 빼고(값이 비면 셀을 지움) version을 올린다.
 * 가리키지 않으면 행만 지우고 version은 그대로다. 제출본이 가리키는 첨부(사용자 결정 Q)는 셀에서만 빼고 행·파일은 남긴다. 파일은 커밋 뒤에 지운다. 내 엔트리의 내 첨부가 아니면 403.
 */
export async function deleteAttachment(scope: Scope, entryId: string, attachmentId: string, at?: Date): Promise<EntryView> {
  const files: string[] = [];
  const view = await db.$transaction(async (tx) => {
    const deadline = await lockOwnEntry(tx, scope, entryId);
    const when = at ?? now();
    const row = await loadOwnEntry(scope.studentId, scope.courseId, entryId, tx);
    assertWritableEntry(row, deadline, when);
    const attachment = await tx.entryAttachment.findFirst({ where: { id: attachmentId, entryId, studentId: scope.studentId }, select: { id: true, storageKey: true, columnKey: true, rowId: true } });
    if (!attachment) throw forbidden();

    if (!(await preservedAttachmentIds(tx, scope.studentId, entryId)).has(attachment.id)) {
      await tx.entryAttachment.delete({ where: { id: attachment.id } });
      files.push(attachment.storageKey);
    }
    const ids = idsOf(dataOf(row).rows?.find((r) => r.id === attachment.rowId)?.cells[attachment.columnKey]);
    if (!ids.includes(attachment.id)) return toView(tx, scope.studentId, row);
    const rest = ids.filter((id) => id !== attachment.id);
    const next = applyEntryChanges(schemaOf(row.template), dataOf(row), {
      cells: [{ rowId: attachment.rowId, key: attachment.columnKey, value: rest.length > 0 ? rest : null }],
      rows: { add: [], remove: [], order: [] },
    });
    return commitDataChange(tx, scope, row, next, when);
  });
  await removeStored(files);
  return view;
}

/** 공용 iPad에 사진이 남지 않게 no-store로 낸다. */
const CACHE_CONTROL = "private, no-store";
const FILE_SELECT = { storageKey: true, mime: true, originalName: true } as const;
const served = (a: { storageKey: string; mime: string; originalName: string }): ServedFile => ({ storageKey: a.storageKey, mime: a.mime, name: a.originalName, cacheControl: CACHE_CONTROL });

/** 학생: 내 엔트리의 내 첨부만(헤더 없는 GET이라 권한은 세션이 정한다). 아니면 같은 403. `entry`는 호출부가 loadOwnEntry로 소유·공개를 확인한 것이다(시간대 검사가 그 사이에 든다). */
export async function findStudentAttachment(scope: Scope, entry: EntryRow, attachmentId: string): Promise<ServedFile> {
  const attachment = await db.entryAttachment.findFirst({ where: { id: attachmentId, entryId: entry.id, studentId: scope.studentId }, select: FILE_SELECT });
  if (!attachment) throw forbidden();
  return served(attachment);
}

/** 교사: 내 강좌 엔트리의 첨부만(`template: { courseId, course: { teacherId } }`). owner도 마찬가지. 제출본이 가리키는 보존 첨부도 같은 행이라 그대로 내준다. 아니면 같은 403. */
export async function findTeacherAttachment(teacherId: string, courseId: string, entryId: string, attachmentId: string): Promise<ServedFile> {
  const attachment = await db.entryAttachment.findFirst({
    where: { id: attachmentId, entryId, entry: { template: { courseId, course: { teacherId } } } },
    select: FILE_SELECT,
  });
  if (!attachment) throw forbidden();
  return served(attachment);
}
