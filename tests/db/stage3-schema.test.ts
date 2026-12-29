import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { ORPHAN_AGE_MS, removeStaleFiles } from "../../worker/src/maintenance";
import { makeCourse, makeStudent, makeTeacher, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 3단계 스키마(ADR 0022): sheet_templates · sheet_entries · sheet_entry_versions · entry_attachments · cell_notes.
// FK 삭제 정책, CHECK 제약, 유일 제약, 복합 FK(자식의 student_id = 엔트리의 학생), 교사 조회 조건, 학생 첨부 폴더의 worker 격리를 본다.
// 마이그레이션은 global-setup이 빈 DB에 적용한다(시드된 DB 적용은 dev DB에서 `pnpm db:migrate`로 확인한다).

let world: World;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  await resetRuntime();
});

const columnsOf = async (table: string) =>
  (
    await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`
  ).map((r) => r.column_name).sort();

const enumLabels = async (type: string) =>
  (
    await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = ${type} ORDER BY e.enumsortorder`
  ).map((r) => r.enumlabel);

const schemaDoc = (over: { mode?: string; version?: number } = {}) => ({
  version: over.version ?? 1,
  mode: over.mode ?? "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 5,
  columns: [{ key: "memo", label: "메모", type: "text" }],
});

const makeTemplate = (data: Partial<Prisma.SheetTemplateUncheckedCreateInput> = {}) =>
  db.sheetTemplate.create({ data: { courseId: world.courseA.id, title: "수행평가 1", schemaJson: schemaDoc(), ...data } });

const NOW = new Date("2026-12-01T10:00:00+09:00");
const makeEntry = (templateId: string, studentId = world.studentA1.id, data: Partial<Prisma.SheetEntryUncheckedCreateInput> = {}) =>
  db.sheetEntry.create({ data: { templateId, studentId, ...data } });

/** 학생이 저장한 draft 엔트리 */
const makeDraft = async (studentId = world.studentA1.id, templateId?: string) =>
  makeEntry(templateId ?? (await makeTemplate()).id, studentId, {
    status: "draft",
    dataJson: { rows: [{ id: "r1", cells: { memo: "안녕" } }] },
    lastSavedAt: NOW,
  });

const KEY = (n = 1) => `entry/ab/${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
let attachSeq = 0;
const attach = (entryId: string, studentId: string, over: Partial<Prisma.EntryAttachmentUncheckedCreateInput> = {}) =>
  db.entryAttachment.create({
    data: {
      entryId,
      studentId,
      columnKey: "photo",
      rowId: "r1",
      storageKey: KEY(++attachSeq),
      originalName: "풀이.jpg",
      mime: "image/jpeg",
      size: 1024,
      sha256: "a".repeat(64),
      ...over,
    },
  });

const note = (entryId: string, studentId: string, teacherId: string, over: Partial<Prisma.CellNoteUncheckedCreateInput> = {}) =>
  db.cellNote.create({ data: { entryId, studentId, teacherId, rowId: "r1", columnKey: "memo", body: "잘했어요", ...over } });

describe("열 목록과 열거형", () => {
  it("3단계 표 다섯 개의 열이 ADR 0022와 같다 (sheet_entries·versions·attachments·notes에 course_id는 없다)", async () => {
    expect(await columnsOf("sheet_templates")).toEqual(
      ["archived_at", "copied_from_id", "course_id", "created_at", "due_at", "id", "mode", "published", "schema_json", "title", "updated_at", "version"],
    );
    expect(await columnsOf("sheet_entries")).toEqual(
      [
        "created_at", "data_json", "graded_at", "id", "last_saved_at", "reopened_at", "score", "status", "student_id", "submitted_at",
        "teacher_json", "template_id", "updated_at", "version",
      ],
    );
    expect(await columnsOf("sheet_entry_versions")).toEqual(
      ["created_at", "data_json", "entry_id", "graded_at", "id", "reason", "score", "status", "student_id", "submitted_at", "teacher_json", "version"],
    );
    expect(await columnsOf("entry_attachments")).toEqual(
      ["column_key", "created_at", "entry_id", "id", "mime", "original_name", "row_id", "sha256", "size", "storage_key", "student_id"],
    );
    expect(await columnsOf("cell_notes")).toEqual(
      ["body", "column_key", "created_at", "entry_id", "id", "row_id", "student_id", "teacher_id", "updated_at"],
    );
  });

  it("열거형: 모드 둘, 상태 넷(empty → draft → submitted → graded 순), 스냅숏 이유 여섯", async () => {
    expect(await enumLabels("sheet_mode")).toEqual(["assessment", "portfolio"]);
    expect(await enumLabels("sheet_entry_status")).toEqual(["empty", "draft", "submitted", "graded"]);
    expect(await enumLabels("entry_version_reason")).toEqual(["submit", "reopen", "periodic", "grade", "regrade", "restore"]);
  });
});

describe("sheet_templates", () => {
  it("기본값: assessment·version 1·비공개·보관 아님", async () => {
    expect(await makeTemplate()).toMatchObject({ mode: "assessment", version: 1, published: false, archivedAt: null, copiedFromId: null });
  });

  it("CHECK: 제목은 공백만일 수 없고 version은 1 이상, schema_json은 객체", async () => {
    await expect(makeTemplate({ title: "   " })).rejects.toThrow(/sheet_templates_title_not_blank/);
    await expect(makeTemplate({ version: 0, schemaJson: schemaDoc({ version: 0 }) })).rejects.toThrow(/sheet_templates_version_positive/);
    await expect(makeTemplate({ schemaJson: [] })).rejects.toThrow(/sheet_templates_schema_is_object/);
    await expect(makeTemplate({ schemaJson: "text" })).rejects.toThrow(/sheet_templates_schema_is_object/);
  });

  it("CHECK: 열의 mode·version은 schema_json 안의 값과 같아야 한다", async () => {
    await expect(makeTemplate({ mode: "portfolio" })).rejects.toThrow(/sheet_templates_schema_mode_matches/);
    await expect(makeTemplate({ mode: "portfolio", schemaJson: schemaDoc({ mode: "portfolio" }) })).resolves.toMatchObject({ mode: "portfolio" });
    await expect(makeTemplate({ version: 2 })).rejects.toThrow(/sheet_templates_schema_version_matches/);
    await expect(makeTemplate({ version: 2, schemaJson: schemaDoc({ version: 2 }) })).resolves.toMatchObject({ version: 2 });
    await expect(makeTemplate({ schemaJson: { mode: "assessment" } })).rejects.toThrow(/sheet_templates_schema_version_matches/); // 키가 없는 문서
    await expect(makeTemplate({ schemaJson: { version: 1 } })).rejects.toThrow(/sheet_templates_schema_mode_matches/);
  });

  it("CHECK: schema_json은 256KiB 이하", async () => {
    const big = { ...schemaDoc(), note: "가".repeat(100_000) };
    await expect(makeTemplate({ schemaJson: big })).rejects.toThrow(/sheet_templates_schema_size/);
  });

  it("copied_from_id: 같은 표를 가리키고 원본을 지우면 사본의 값이 null이 된다 (ADR 0014)", async () => {
    const original = await makeTemplate();
    const copy = await makeTemplate({ courseId: world.courseB.id, copiedFromId: original.id });
    expect(copy.copiedFromId).toBe(original.id);
    await db.sheetTemplate.delete({ where: { id: original.id } });
    expect(await db.sheetTemplate.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ copiedFromId: null });
  });

  it("강좌 → 템플릿은 RESTRICT: 템플릿이 있으면 강좌를 못 지우고, 비우면 지워진다", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    const template = await makeTemplate({ courseId: course.id });
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.sheetTemplate.delete({ where: { id: template.id } });
    await db.course.delete({ where: { id: course.id } });
  });
});

describe("sheet_entries", () => {
  it("기본값: empty·version 1·빈 JSON 둘·시각 null", async () => {
    const entry = await makeEntry((await makeTemplate()).id);
    expect(entry).toMatchObject({ status: "empty", version: 1, dataJson: {}, teacherJson: {}, score: null, submittedAt: null, gradedAt: null, reopenedAt: null, lastSavedAt: null });
  });

  it("학생당 템플릿당 한 행이다 (template_id, student_id) 유일. 다른 학생·다른 템플릿은 된다", async () => {
    const template = await makeTemplate();
    await makeEntry(template.id, world.studentA1.id);
    await expect(makeEntry(template.id, world.studentA1.id)).rejects.toMatchObject({ code: "P2002" });
    await expect(makeEntry(template.id, world.studentA2.id)).resolves.toBeTruthy();
    await expect(makeEntry((await makeTemplate()).id, world.studentA1.id)).resolves.toBeTruthy();
  });

  it("CHECK: 제출·채점 상태와 시각이 어긋나지 않는다", async () => {
    const t = (await makeTemplate()).id;
    const base = { dataJson: { rows: [] }, lastSavedAt: NOW };
    await expect(makeEntry(t, world.studentA1.id, { ...base, status: "submitted" })).rejects.toThrow(/sheet_entries_submitted_at_by_status/);
    await expect(makeEntry(t, world.studentA1.id, { ...base, status: "draft", submittedAt: NOW })).rejects.toThrow(/sheet_entries_submitted_at_by_status/);
    await expect(makeEntry(t, world.studentA1.id, { ...base, status: "graded", submittedAt: NOW })).rejects.toThrow(/sheet_entries_graded_at_by_status/);
    await expect(makeEntry(t, world.studentA1.id, { ...base, status: "submitted", submittedAt: NOW, gradedAt: NOW })).rejects.toThrow(/sheet_entries_graded_at_by_status/);
    await expect(makeEntry(t, world.studentA1.id, { ...base, status: "graded", submittedAt: NOW, gradedAt: NOW })).resolves.toMatchObject({ status: "graded" });
    await expect(makeEntry(t, world.studentA2.id, { ...base, status: "submitted", submittedAt: NOW })).resolves.toMatchObject({ status: "submitted" });
  });

  it("CHECK: empty가 아니면 last_saved_at이 있고, empty면 학생 입력(data_json)이 없다", async () => {
    const t = (await makeTemplate()).id;
    await expect(makeEntry(t, world.studentA1.id, { status: "draft", dataJson: { rows: [] } })).rejects.toThrow(/sheet_entries_saved_at_by_status/);
    await expect(makeEntry(t, world.studentA1.id, { status: "empty", dataJson: { rows: [] } })).rejects.toThrow(/sheet_entries_empty_has_no_input/);
    // 교사가 teacherOnly 값을 먼저 쓴 empty 행은 teacher_json만 가진다
    await expect(makeEntry(t, world.studentA2.id, { status: "empty", teacherJson: { cells: { r1: { score: 5 } } } })).resolves.toMatchObject({ status: "empty" });
  });

  it("CHECK: version 1 이상, 점수는 0 이상, JSON은 객체이고 크기 상한이 있다", async () => {
    const t = (await makeTemplate()).id;
    await expect(makeEntry(t, world.studentA1.id, { version: 0 })).rejects.toThrow(/sheet_entries_version_positive/);
    await expect(makeEntry(t, world.studentA1.id, { score: -1 })).rejects.toThrow(/sheet_entries_score_nonneg/);
    await expect(makeEntry(t, world.studentA1.id, { teacherJson: [] })).rejects.toThrow(/sheet_entries_json_objects/);
    const big = (n: number) => ({ rows: [{ id: "r1", cells: { memo: "가".repeat(n) } }] });
    await expect(makeEntry(t, world.studentA1.id, { status: "draft", lastSavedAt: NOW, dataJson: big(400_000) })).rejects.toThrow(/sheet_entries_json_size/);
    await expect(makeEntry(t, world.studentA1.id, { teacherJson: { cells: { r1: { feedback: "나".repeat(100_000) } } } })).rejects.toThrow(/sheet_entries_json_size/);
    await expect(makeEntry(t, world.studentA1.id, { status: "draft", lastSavedAt: NOW, dataJson: big(1000), score: "9.5" })).resolves.toMatchObject({ status: "draft" });
  });

  it("템플릿 삭제: 엔트리가 하나라도 있으면 RESTRICT, 엔트리가 없으면 삭제된다 (보관은 archived_at)", async () => {
    const withEntry = await makeTemplate();
    const entry = await makeEntry(withEntry.id);
    await expect(db.sheetTemplate.delete({ where: { id: withEntry.id } })).rejects.toMatchObject({ code: "P2003" });
    // 보관은 삭제가 아니라 열 하나다: 엔트리는 그대로 남는다
    const archived = await db.sheetTemplate.update({ where: { id: withEntry.id }, data: { archivedAt: NOW } });
    expect(archived.archivedAt).toEqual(NOW);
    expect(await db.sheetEntry.count({ where: { id: entry.id } })).toBe(1);

    const empty = await makeTemplate();
    await db.sheetTemplate.delete({ where: { id: empty.id } });
    expect(await db.sheetTemplate.count({ where: { id: empty.id } })).toBe(0);
  });

  it("학생 삭제는 RESTRICT다: 엔트리·버전·첨부·메모가 있는 학생은 지울 수 없다 (학생을 빼는 방법은 inactive뿐)", async () => {
    const student = await makeStudent({ course: world.courseA });
    const entry = await makeDraft(student.id);
    await expect(db.student.delete({ where: { id: student.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.sheetEntryVersion.create({ data: { entryId: entry.id, studentId: student.id, version: 1, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } });
    await attach(entry.id, student.id);
    await note(entry.id, student.id, world.teacherA.id);
    await expect(db.student.delete({ where: { id: student.id } })).rejects.toMatchObject({ code: "P2003" });
    // 엔트리를 지워도(CASCADE로 버전·메모는 사라진다) 첨부가 남아 있으면 엔트리부터 못 지운다
    await expect(db.sheetEntry.delete({ where: { id: entry.id } })).rejects.toMatchObject({ code: "P2003" });
  });
});

describe("복합 FK: 자식의 student_id는 엔트리의 학생과 같다", () => {
  it("버전·첨부·메모는 엔트리의 학생 id로만 만들 수 있다", async () => {
    const entry = await makeDraft(world.studentA1.id);
    const other = world.studentA2.id;
    await expect(db.sheetEntryVersion.create({ data: { entryId: entry.id, studentId: other, version: 1, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } })).rejects.toMatchObject({ code: "P2003" });
    await expect(attach(entry.id, other)).rejects.toMatchObject({ code: "P2003" });
    await expect(note(entry.id, other, world.teacherA.id)).rejects.toMatchObject({ code: "P2003" });

    await expect(db.sheetEntryVersion.create({ data: { entryId: entry.id, studentId: world.studentA1.id, version: 1, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } })).resolves.toBeTruthy();
    await expect(attach(entry.id, world.studentA1.id)).resolves.toBeTruthy();
    await expect(note(entry.id, world.studentA1.id, world.teacherA.id)).resolves.toBeTruthy();
  });

  it("없는 엔트리를 가리킬 수 없다", async () => {
    const missing = "00000000-0000-4000-8000-000000000009";
    await expect(attach(missing, world.studentA1.id)).rejects.toMatchObject({ code: "P2003" });
    await expect(note(missing, world.studentA1.id, world.teacherA.id)).rejects.toMatchObject({ code: "P2003" });
  });
});

describe("sheet_entry_versions", () => {
  const snapshot = (entryId: string, studentId: string, version: number, over: Partial<Prisma.SheetEntryVersionUncheckedCreateInput> = {}) =>
    db.sheetEntryVersion.create({ data: { entryId, studentId, version, dataJson: { rows: [] }, teacherJson: {}, status: "draft", reason: "periodic", ...over } });

  it("엔트리당 버전 번호는 유일하다. 이유는 submit·reopen·periodic·grade·regrade·restore다", async () => {
    const entry = await makeDraft();
    await snapshot(entry.id, entry.studentId, 1, { reason: "submit", status: "submitted" });
    await expect(snapshot(entry.id, entry.studentId, 1)).rejects.toMatchObject({ code: "P2002" });
    await snapshot(entry.id, entry.studentId, 2, { reason: "reopen" });
    await snapshot(entry.id, entry.studentId, 3, { reason: "periodic" });
    await snapshot(entry.id, entry.studentId, 4, { reason: "grade" });
    await snapshot(entry.id, entry.studentId, 5, { reason: "regrade" });
    await snapshot(entry.id, entry.studentId, 7, { reason: "restore" });
    expect((await db.sheetEntryVersion.findMany({ where: { entryId: entry.id }, orderBy: { version: "asc" } })).map((v) => v.reason)).toEqual(["submit", "reopen", "periodic", "grade", "regrade", "restore"]);
    await expect(snapshot(entry.id, entry.studentId, 6, { reason: "auto" as never })).rejects.toThrow();
  });

  it("증거 열: 쓰기 직후의 점수·제출·채점 시각을 담고 점수는 0 이상", async () => {
    const entry = await makeDraft();
    const row = await snapshot(entry.id, entry.studentId, 1, { reason: "submit", status: "graded", score: "8.5", submittedAt: NOW, gradedAt: NOW });
    expect(row).toMatchObject({ submittedAt: NOW, gradedAt: NOW });
    expect(Number(row.score)).toBe(8.5);
    await expect(snapshot(entry.id, entry.studentId, 2, { score: -1 })).rejects.toThrow(/sheet_entry_versions_score_nonneg/);
  });

  it("복합 FK의 ON UPDATE는 NO ACTION이다 (id·student_id 변경을 전파하지 않는다)", async () => {
    const rows = await db.$queryRaw<{ conname: string; confupdtype: string }[]>`
      SELECT conname, confupdtype::text AS confupdtype FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'sheet_entries'::regclass AND conrelid <> 'sheet_entries'::regclass AND array_length(conkey, 1) = 2`;
    expect(rows.map((r) => r.conname).sort()).toEqual([
      "ai_threads_entry_id_student_id_fkey", // 4단계(ADR 0024)
      "cell_notes_entry_id_student_id_fkey", "entry_attachments_entry_id_student_id_fkey", "sheet_entry_versions_entry_id_student_id_fkey",
    ]);
    for (const row of rows) expect(row.confupdtype, row.conname).toBe("a");
  });

  it("CHECK: version 1 이상, JSON은 객체이고 크기 상한이 있다", async () => {
    const entry = await makeDraft();
    await expect(snapshot(entry.id, entry.studentId, 0)).rejects.toThrow(/sheet_entry_versions_version_positive/);
    await expect(snapshot(entry.id, entry.studentId, 1, { dataJson: [] })).rejects.toThrow(/sheet_entry_versions_json_objects/);
    await expect(snapshot(entry.id, entry.studentId, 1, { dataJson: { rows: [{ cells: { memo: "가".repeat(400_000) } }] } })).rejects.toThrow(/sheet_entry_versions_json_size/);
  });

  it("엔트리를 지우면 함께 지워진다 (CASCADE)", async () => {
    const entry = await makeDraft();
    await snapshot(entry.id, entry.studentId, 1);
    await db.sheetEntry.delete({ where: { id: entry.id } });
    expect(await db.sheetEntryVersion.count()).toBe(0);
  });
});

describe("entry_attachments", () => {
  it("엔트리 → 첨부는 RESTRICT: 첨부가 있는 엔트리는 DB가 못 지운다 (파일 정리는 서비스 한 곳, ADR 0022 1절)", async () => {
    const entry = await makeDraft();
    const attachment = await attach(entry.id, entry.studentId);
    await expect(db.sheetEntry.delete({ where: { id: entry.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.entryAttachment.delete({ where: { id: attachment.id } });
    await db.sheetEntry.delete({ where: { id: entry.id } });
  });

  it("CHECK: png·jpeg·webp만 (HEIC·gif·pdf는 거부)", async () => {
    const entry = await makeDraft();
    for (const mime of ["image/png", "image/jpeg", "image/webp"]) await expect(attach(entry.id, entry.studentId, { mime })).resolves.toMatchObject({ mime });
    for (const mime of ["image/heic", "image/gif", "application/pdf", "IMAGE/PNG"]) await expect(attach(entry.id, entry.studentId, { mime })).rejects.toThrow(/entry_attachments_mime_image/);
  });

  it("CHECK: 크기는 1바이트 이상 5MiB 이하", async () => {
    const entry = await makeDraft();
    await expect(attach(entry.id, entry.studentId, { size: 5 * 1024 * 1024 })).resolves.toBeTruthy();
    await expect(attach(entry.id, entry.studentId, { size: 5 * 1024 * 1024 + 1 })).rejects.toThrow(/entry_attachments_size_range/);
    await expect(attach(entry.id, entry.studentId, { size: 0 })).rejects.toThrow(/entry_attachments_size_range/);
  });

  it("CHECK: sha256은 소문자 16진 64자, row_id는 안전한 문자만", async () => {
    const entry = await makeDraft();
    for (const sha256 of ["A".repeat(64), "a".repeat(63), "g".repeat(64)]) await expect(attach(entry.id, entry.studentId, { sha256 })).rejects.toThrow(/entry_attachments_sha256_format/);
    for (const rowId of ["", "a b", "../x", "가", "x".repeat(41)]) await expect(attach(entry.id, entry.studentId, { rowId })).rejects.toThrow(/entry_attachments_row_id_format/);
    await expect(attach(entry.id, entry.studentId, { rowId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" })).resolves.toBeTruthy();
  });

  it("CHECK: column_key는 열 key 규칙(영문으로 시작, 영숫자·밑줄 40자)이고 original_name은 1~255자", async () => {
    const entry = await makeDraft();
    for (const columnKey of ["", "1abc", "a-b", "a b", "../x", "가", "a".repeat(41)]) await expect(attach(entry.id, entry.studentId, { columnKey }), columnKey).rejects.toThrow(/entry_attachments_column_key_format/);
    await expect(attach(entry.id, entry.studentId, { columnKey: "photo_2" })).resolves.toBeTruthy();
    await expect(attach(entry.id, entry.studentId, { originalName: "" })).rejects.toThrow(/entry_attachments_original_name_length/);
    await expect(attach(entry.id, entry.studentId, { originalName: "가".repeat(256) })).rejects.toThrow(/entry_attachments_original_name_length/);
    await expect(attach(entry.id, entry.studentId, { originalName: "가".repeat(255) })).resolves.toBeTruthy();
  });

  it("CHECK: 저장 키는 entry/<ab>/<uuid>이고 교수 자료의 키(ab/<uuid>)·경로 조작은 거부, 키는 유일", async () => {
    const entry = await makeDraft();
    const uuid = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    for (const storageKey of [`ab/${uuid}`, `entry/${uuid}`, `entry/../ab/${uuid}`, `entry/ab/${uuid}.jpg`, `/entry/ab/${uuid}`, `entry/AB/${uuid}`]) {
      await expect(attach(entry.id, entry.studentId, { storageKey }), storageKey).rejects.toThrow(/entry_attachments_storage_key_format/);
    }
    await attach(entry.id, entry.studentId, { storageKey: `entry/0a/${uuid}` });
    await expect(attach(entry.id, entry.studentId, { storageKey: `entry/0a/${uuid}` })).rejects.toMatchObject({ code: "P2002" });
  });
});

describe("cell_notes", () => {
  it("셀 하나에 메모 하나다 (entry, row, column 유일). 다른 셀·다른 엔트리는 된다", async () => {
    const entry = await makeDraft();
    await note(entry.id, entry.studentId, world.teacherA.id);
    await expect(note(entry.id, entry.studentId, world.teacherA.id)).rejects.toMatchObject({ code: "P2002" });
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { columnKey: "other" })).resolves.toBeTruthy();
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { rowId: "r2" })).resolves.toBeTruthy();
  });

  it("CHECK: 본문은 1~2000자, row_id는 안전한 문자만", async () => {
    const entry = await makeDraft();
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { body: "" })).rejects.toThrow(/cell_notes_body_length/);
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { body: "가".repeat(2001) })).rejects.toThrow(/cell_notes_body_length/);
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { rowId: "r 1" })).rejects.toThrow(/cell_notes_row_id_format/);
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { columnKey: "1a" })).rejects.toThrow(/cell_notes_column_key_format/);
    await expect(note(entry.id, entry.studentId, world.teacherA.id, { body: "가".repeat(2000) })).resolves.toBeTruthy();
  });

  it("교사 삭제는 RESTRICT, 엔트리를 지우면 메모도 함께 지워진다 (CASCADE)", async () => {
    const teacher = await makeTeacher();
    const entry = await makeDraft();
    await note(entry.id, entry.studentId, teacher.id);
    await expect(db.teacher.delete({ where: { id: teacher.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.sheetEntry.delete({ where: { id: entry.id } });
    expect(await db.cellNote.count()).toBe(0);
    await db.teacher.delete({ where: { id: teacher.id } });
  });
});

describe("교사 조회 조건 (절대 규칙 2): 목록은 course: { teacherId }로 한정된다", () => {
  it("교사 A의 조건에는 교사 B 강좌의 엔트리·메모·첨부·버전이 섞이지 않는다", async () => {
    const a = await makeDraft(world.studentA1.id);
    const tb = await makeTemplate({ courseId: world.courseB.id });
    const b = await makeEntry(tb.id, world.studentB1.id, { status: "draft", dataJson: { rows: [] }, lastSavedAt: NOW });
    await note(b.id, b.studentId, world.teacherB.id);
    await attach(b.id, b.studentId);
    await db.sheetEntryVersion.create({ data: { entryId: b.id, studentId: b.studentId, version: 1, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } });

    const mine = { template: { course: { teacherId: world.teacherA.id } } };
    expect((await db.sheetEntry.findMany({ where: mine })).map((e) => e.id)).toEqual([a.id]);
    expect(await db.cellNote.count({ where: { entry: mine } })).toBe(0);
    expect(await db.entryAttachment.count({ where: { entry: mine } })).toBe(0);
    expect(await db.sheetEntryVersion.count({ where: { entry: mine } })).toBe(0);

    const theirs = { template: { course: { teacherId: world.teacherB.id } } };
    expect((await db.sheetEntry.findMany({ where: theirs })).map((e) => e.id)).toEqual([b.id]);
    expect(await db.cellNote.count({ where: { entry: theirs } })).toBe(1);
    expect(await db.entryAttachment.count({ where: { entry: theirs } })).toBe(1);
  });

  it("학생 조건(student_id)은 같은 템플릿의 다른 학생 행을 돌려주지 않는다", async () => {
    const template = await makeTemplate();
    const one = await makeEntry(template.id, world.studentA1.id);
    await makeEntry(template.id, world.studentA2.id);
    expect((await db.sheetEntry.findMany({ where: { templateId: template.id, studentId: world.studentA1.id } })).map((e) => e.id)).toEqual([one.id]);
  });
});

describe("학생 첨부 폴더는 worker의 고아 파일 정리와 격리된다 (ADR 0022 4절)", () => {
  let filesDir: string;
  beforeEach(() => {
    filesDir = mkdtempSync(join(tmpdir(), "classroom-stage3-"));
    vi.stubEnv("FILES_DIR", filesDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(filesDir, { recursive: true, force: true });
  });

  const touchOld = (path: string, parent: string) => {
    mkdirSync(parent, { recursive: true });
    writeFileSync(path, "x");
    const old = new Date(Date.now() - ORPHAN_AGE_MS - 3_600_000);
    utimesSync(path, old, old);
  };

  it("entry/ 아래의 오래된 파일은 DB 행이 없어도 지우지 않고, 같은 모양의 교수 자료 키는 지운다", async () => {
    const uuid = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const student = join(filesDir, "entry", "0a", uuid);
    const material = join(filesDir, "0b", "0b1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
    touchOld(student, join(filesDir, "entry", "0a"));
    touchOld(material, join(filesDir, "0b"));

    const result = await removeStaleFiles();

    expect(result.unreferenced).toBe(1);
    expect(existsSync(student)).toBe(true);
    expect(existsSync(material)).toBe(false);
  });
});
