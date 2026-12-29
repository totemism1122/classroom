import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { db } from "@/lib/db";
import { studentLimitKeys } from "@/modules/auth/rate-limit";
import { newEntryStorageKey, pathForKey } from "@/modules/files/storage";
import type { TemplateSchema } from "@/modules/sheets/types";

// 학생 한 명의 자료를 학생 데이터 표마다 한 벌씩 만든다(삭제·내려받기 시험이 함께 쓴다). FILES_DIR은 호출한 시험이 정한다.

export const PNG = readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "files", "sample.png"));

export const SHEET: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "소감", type: "text" },
    { key: "photo", label: "풀이 사진", type: "image", maxCount: 2 },
    { key: "score", label: "교사점수", type: "number", teacherOnly: true },
    { key: "gone", label: "숨긴열", type: "text", hidden: true },
  ],
};

/** 저장 파일을 실제로 쓰고 키를 돌려준다. */
export function writeEntryFile(bytes: Buffer = PNG): string {
  const key = newEntryStorageKey();
  mkdirSync(dirname(pathForKey(key)), { recursive: true });
  writeFileSync(pathForKey(key), bytes);
  return key;
}

export type SeedSpec = {
  studentId: string;
  /** 과제·AI 기록이 속하는 강좌(이동 전 강좌일 수 있다) */
  courseId: string;
  teacherId: string;
  title?: string;
  mode?: "assessment" | "portfolio";
  published?: boolean;
  archived?: boolean;
  status?: "draft" | "submitted" | "graded";
  /** 시험이 결과에서 찾아볼 학생 글 */
  text?: string;
  /** 사진 파일 내용(기본 작은 PNG) */
  photo?: Buffer;
};

export async function seedWork(spec: SeedSpec) {
  const { studentId, courseId, teacherId } = spec;
  const mode = spec.mode ?? "assessment";
  const text = spec.text ?? `글-${crypto.randomUUID().slice(0, 8)}`;
  const template = await db.sheetTemplate.create({
    data: {
      courseId,
      title: spec.title ?? "과제",
      mode,
      schemaJson: { ...SHEET, mode } as object,
      published: spec.published ?? true,
      archivedAt: spec.archived ? new Date() : null,
    },
  });
  const attachmentId = crypto.randomUUID();
  const storageKey = writeEntryFile(spec.photo);
  const data = { rows: [{ id: "r1", cells: { memo: text, photo: [attachmentId], gone: `숨김-${text}` } }] };
  const entry = await db.sheetEntry.create({
    data: {
      templateId: template.id,
      studentId,
      dataJson: data,
      teacherJson: { cells: { r1: { score: 7 } } },
      score: 93,
      status: spec.status ?? "graded",
      lastSavedAt: new Date("2094-12-01T01:00:00Z"),
      submittedAt: (spec.status ?? "graded") === "draft" ? null : new Date("2094-12-01T02:00:00Z"),
      gradedAt: (spec.status ?? "graded") === "graded" ? new Date("2094-12-01T02:30:00Z") : null,
    },
  });
  await db.sheetDueExtension.create({ data: { templateId: template.id, studentId, untilAt: new Date("2094-12-31T00:00:00Z") } });
  await db.entryAttachment.create({
    data: { id: attachmentId, entryId: entry.id, studentId, columnKey: "photo", rowId: "r1", storageKey, originalName: "내사진.png", mime: "image/png", size: PNG.length, sha256: "a".repeat(64) },
  });
  await db.sheetEntryVersion.create({
    data: { entryId: entry.id, studentId, version: 1, dataJson: { rows: [{ id: "r1", cells: { memo: `이력-${text}` } }] }, teacherJson: {}, status: "submitted", reason: "submit" },
  });
  await db.cellNote.create({ data: { entryId: entry.id, studentId, teacherId, rowId: "r1", columnKey: "memo", body: `메모-${text}` } });
  return { template, entry, storageKey, text };
}

export async function seedAi(spec: { studentId: string; courseId: string; entryId?: string; question: string; answer: string }) {
  const { studentId, courseId } = spec;
  const thread = await db.aiThread.create({ data: { studentId, courseId, entryId: spec.entryId ?? null } });
  await db.aiMessage.create({ data: { threadId: thread.id, courseId, studentId, role: "user", content: spec.question, createdAt: new Date("2094-12-01T03:00:00Z") } });
  await db.aiMessage.create({ data: { threadId: thread.id, courseId, studentId, role: "assistant", content: spec.answer, costUsd: "0.001", createdAt: new Date("2094-12-01T03:00:01Z") } });
  return thread;
}

/** 로그인 관련 행(세션·remember·학생 키의 한도 기록)과 알림·감사 기록. */
export async function seedTraces(spec: { studentId: string; courseId: string; teacherId: string; number: number; entryId?: string }) {
  const { studentId, courseId, teacherId, number, entryId } = spec;
  const later = new Date("2095-01-01T00:00:00Z");
  await db.session.create({ data: { tokenHash: `s-${crypto.randomUUID()}`, studentId, expiresAt: later, revokedAt: new Date() } });
  await db.rememberToken.create({ data: { studentId, selector: `sel-${crypto.randomUUID()}`, validatorHash: "v", expiresAt: later, hardExpiresAt: later } });
  for (const key of studentLimitKeys(studentId)) await db.loginAttempt.create({ data: { key, failCount: 1, windowStartedAt: new Date() } });
  await db.notification.create({ data: { teacherId, courseId, studentId, kind: "duplicate_session", body: `${number}번 학생이 여러 기기에서 로그인` } });
  const audit = (actorType: "student" | "teacher", action: string, target: string | null, meta: Record<string, string | number>) =>
    db.auditLog.create({ data: { actorType, actorId: actorType === "student" ? studentId : teacherId, courseId, action, target, meta } });
  await audit("student", "student.login", null, { ua: "iPad Safari" });
  await audit("student", "sheet.submit", entryId ?? null, { templateId: "t", studentNumber: number });
  await audit("teacher", "sheet.grade", entryId ?? studentId, { templateId: "t", studentNumber: number });
  await audit("teacher", "student.update", studentId, { number, previousNumber: number + 1, status: "inactive" });
}
