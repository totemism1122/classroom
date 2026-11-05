import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { makeCourse, makeStudent, makeTeacher, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 2단계 스키마(ADR 0018): materials · material_files · file_blobs · units · problems · problem_images · problem_views.
// 삭제 정책(FK)과 CHECK 제약, 기본값, blob 참조 수(참조 표의 행 수)와 경합을 본다. 마이그레이션은 global-setup이 빈 DB에 적용한다.

let world: World;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});

// 월드(교사·학년도·강좌·학생)는 남기고 시험이 쌓은 행만 지운다.
beforeEach(async () => {
  await resetRuntime();
});

const columnsOf = async (table: string) =>
  (
    await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`
  ).map((r) => r.column_name).sort();

let blobSeq = 0;
const makeBlob = (overrides: Partial<{ status: "none" | "queued" | "ready" | "failed"; size: number; sha256: string; mime: string }> = {}) =>
  db.fileBlob.create({
    data: {
      storageKey: `ab/blob-${++blobSeq}-${crypto.randomUUID()}`,
      originalName: "자료.pdf",
      mime: overrides.mime ?? "application/pdf",
      size: overrides.size ?? 1024,
      sha256: overrides.sha256 ?? "a".repeat(64),
      createdByTeacherId: world.teacherA.id,
      ...(overrides.status === undefined ? {} : { status: overrides.status }),
    },
  });

const imageRef = (problemId: string, blobId: string, field: "body" | "answer" | "solution" = "body") => ({ problemId, blobId, field });

// 참조 행을 지운 같은 트랜잭션에서 부르는 blob 해제 절차(ADR 0018). 지운 행의 저장 키를 돌려준다(참조가 남았으면 빈 배열).
type RawClient = Pick<typeof db, "$queryRaw">;
// 1) blob 행을 먼저 잠근다(참조를 추가하는 쪽의 KEY SHARE와 직렬화된다). 2) 별도 문장으로 조건부 삭제한다:
// READ COMMITTED에서는 두 번째 문장이 새 스냅숏을 받아, 잠금을 기다리는 사이 커밋된 참조를 보고 0행으로 끝난다(오류 없음).
const releaseBlob = async (client: RawClient, blobId: string) => {
  await client.$queryRaw`SELECT id FROM file_blobs WHERE id = ${blobId}::uuid FOR UPDATE`;
  return client.$queryRaw<{ storage_key: string }[]>`
    DELETE FROM file_blobs f WHERE f.id = ${blobId}::uuid
      AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
      AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
    RETURNING f.storage_key`;
};

const makeMaterial = (courseId = world.courseA.id, extra: { copiedFromId?: string } = {}) =>
  db.material.create({ data: { courseId, title: "1주차 자료", ...extra } });

const makeUnit = (courseId = world.courseA.id, extra: { copiedFromId?: string } = {}) =>
  db.unit.create({ data: { courseId, chapter: "1. 다항식", section: "1-1", title: "다항식의 연산", sort: 1, ...extra } });

const makeProblem = (unitId: string, extra: { copiedFromId?: string; difficulty?: "low" | "mid" | "high" } = {}) =>
  db.problem.create({ data: { unitId, difficulty: extra.difficulty ?? "low", bodyMd: "$1+1$은?", copiedFromId: extra.copiedFromId } });

describe("열 목록", () => {
  it("2단계 표 일곱 개의 열이 ADR 0018과 같다 (file_blobs에 ref_count는 없다)", async () => {
    expect(await columnsOf("materials")).toEqual(
      ["body_md", "copied_from_id", "course_id", "created_at", "id", "pinned", "published", "title", "updated_at"],
    );
    expect(await columnsOf("material_files")).toEqual(
      ["blob_id", "external_url", "id", "kind", "link_public", "material_id", "sort", "title"],
    );
    expect(await columnsOf("file_blobs")).toEqual(
      [
        "created_at", "created_by_teacher_id", "id", "mime", "original_name", "preview_key",
        "sha256", "size", "status", "storage_key",
      ],
    );
    expect(await columnsOf("problem_images")).toEqual(["blob_id", "field", "problem_id"]);
    expect(await columnsOf("units")).toEqual(
      [
        "chapter", "copied_from_id", "course_id", "id", "section", "solution_visible_high", "solution_visible_low",
        "solution_visible_mid", "sort", "title",
      ],
    );
    expect(await columnsOf("problems")).toEqual(
      ["answer_md", "body_md", "copied_from_id", "difficulty", "id", "published", "solution_md", "sort", "unit_id"],
    );
    expect(await columnsOf("problem_views")).toEqual(["dwell_ms", "id", "opened_at", "problem_id", "student_id"]);
  });
});

describe("copied_from_id: 같은 표, 원본 삭제 시 SET NULL (ADR 0014)", () => {
  it("자료 원본을 지우면 사본의 copied_from_id가 null이 되고 사본은 남는다", async () => {
    const original = await makeMaterial();
    const copy = await makeMaterial(world.courseB.id, { copiedFromId: original.id });
    expect(copy.copiedFromId).toBe(original.id);
    await db.material.delete({ where: { id: original.id } });
    expect(await db.material.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ copiedFromId: null });
  });

  it("소단원 원본을 지우면 사본의 copied_from_id가 null이 된다", async () => {
    const original = await makeUnit();
    const copy = await makeUnit(world.courseB.id, { copiedFromId: original.id });
    await db.unit.delete({ where: { id: original.id } });
    expect(await db.unit.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ copiedFromId: null });
  });

  it("문항 원본을 지우면 사본의 copied_from_id가 null이 된다", async () => {
    const original = await makeProblem((await makeUnit()).id);
    const copy = await makeProblem((await makeUnit(world.courseB.id)).id, { copiedFromId: original.id });
    await db.problem.delete({ where: { id: original.id } });
    expect(await db.problem.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ copiedFromId: null });
  });
});

describe("삭제 정책", () => {
  it("강좌 → 자료·소단원은 RESTRICT: 있으면 강좌 삭제가 실패하고, 비운 뒤에는 삭제된다", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    const material = await makeMaterial(course.id);
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.material.delete({ where: { id: material.id } });

    const unit = await makeUnit(course.id);
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.unit.delete({ where: { id: unit.id } });

    await expect(db.course.delete({ where: { id: course.id } })).resolves.toBeTruthy();
  });

  it("강좌 → 학생 RESTRICT는 그대로다(1단계)", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    await makeStudent({ course });
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("소단원 → 문항은 RESTRICT: 문항이 있으면 소단원 삭제가 실패한다(문항 삭제 경로가 그림 참조 수를 정리한다)", async () => {
    const unit = await makeUnit();
    const problem = await makeProblem(unit.id);
    await expect(db.unit.delete({ where: { id: unit.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.problem.delete({ where: { id: problem.id } });
    await expect(db.unit.delete({ where: { id: unit.id } })).resolves.toBeTruthy();
  });

  it("자료 → 첨부 행은 RESTRICT: 첨부가 있으면 자료 삭제가 실패한다(첨부 삭제 경로가 참조 수를 줄인다)", async () => {
    const material = await makeMaterial();
    const file = await db.materialFile.create({
      data: { materialId: material.id, kind: "gdoc_link", title: "문서", externalUrl: "https://docs.google.com/document/d/abc/preview" },
    });
    await expect(db.material.delete({ where: { id: material.id } })).rejects.toMatchObject({ code: "P2003" });
    await db.materialFile.delete({ where: { id: file.id } });
    await expect(db.material.delete({ where: { id: material.id } })).resolves.toBeTruthy();
  });

  it("저장 파일(file_blobs)은 첨부가 가리키는 동안 삭제할 수 없다(RESTRICT)", async () => {
    const blob = await makeBlob();
    const material = await makeMaterial();
    await db.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "pdf", blobId: blob.id } });
    await expect(db.fileBlob.delete({ where: { id: blob.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("교사 → 저장 파일은 RESTRICT: 업로드한 교사는 파일이 남아 있으면 지울 수 없다", async () => {
    const teacher = await makeTeacher();
    await db.fileBlob.create({
      data: { storageKey: `ab/${crypto.randomUUID()}`, originalName: "a.pdf", mime: "application/pdf", size: 1, sha256: "b".repeat(64), createdByTeacherId: teacher.id },
    });
    await expect(db.teacher.delete({ where: { id: teacher.id } })).rejects.toMatchObject({ code: "P2003" });
  });
});

describe("problem_views (학생 데이터, ADR 0018)", () => {
  const view = (problemId: string, studentId: string, extra: { dwellMs?: number } = {}) =>
    db.problemView.create({ data: { problemId, studentId, ...extra } });

  it("opened_at은 서버가 채우고 dwell_ms 기본값은 0이다", async () => {
    const problem = await makeProblem((await makeUnit()).id);
    const row = await view(problem.id, world.studentA1.id);
    expect(row.dwellMs).toBe(0);
    expect(Math.abs(Date.now() - row.openedAt.getTime())).toBeLessThan(60_000);
  });

  it("없는 문항·없는 학생은 FK로 거부된다", async () => {
    const problem = await makeProblem((await makeUnit()).id);
    const missing = "00000000-0000-4000-8000-000000000001";
    await expect(view(missing, world.studentA1.id)).rejects.toMatchObject({ code: "P2003" });
    await expect(view(problem.id, missing)).rejects.toMatchObject({ code: "P2003" });
  });

  it("dwell_ms는 음수가 될 수 없다", async () => {
    const problem = await makeProblem((await makeUnit()).id);
    await expect(view(problem.id, world.studentA1.id, { dwellMs: -1 })).rejects.toThrow(/problem_views_dwell_ms_nonneg/);
    await expect(view(problem.id, world.studentA1.id, { dwellMs: 0 })).resolves.toBeTruthy();
  });

  it("학생 → 열람 기록은 RESTRICT: 열람 기록이 있는 학생은 삭제할 수 없다", async () => {
    const student = await makeStudent({ course: world.courseA });
    const problem = await makeProblem((await makeUnit()).id);
    await view(problem.id, student.id);
    await expect(db.student.delete({ where: { id: student.id } })).rejects.toMatchObject({ code: "P2003" });
    expect(await db.problemView.count({ where: { studentId: student.id } })).toBe(1);
  });

  it("문항 → 열람 기록은 CASCADE: 문항을 지우면 그 문항의 기록만 함께 지워지고 학생·다른 문항 기록은 남는다", async () => {
    const unit = await makeUnit();
    const gone = await makeProblem(unit.id);
    const kept = await makeProblem(unit.id, { difficulty: "mid" });
    await view(gone.id, world.studentA1.id);
    await view(gone.id, world.studentA2.id);
    await view(kept.id, world.studentA1.id);

    await db.problem.delete({ where: { id: gone.id } });

    expect(await db.problemView.count({ where: { problemId: gone.id } })).toBe(0);
    expect(await db.problemView.count({ where: { problemId: kept.id } })).toBe(1);
    expect(await db.student.count({ where: { id: { in: [world.studentA1.id, world.studentA2.id] } } })).toBe(2);
  });
});

describe("file_blobs", () => {
  it("status 기본값은 none이다", async () => {
    const blob = await makeBlob();
    expect(blob).toMatchObject({ status: "none", previewKey: null });
    expect(blob.createdAt).toBeInstanceOf(Date);
  });

  it("blob_status는 none·queued·ready·failed 네 값이다", async () => {
    const rows = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'blob_status' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(["none", "queued", "ready", "failed"]);
  });

  it("size는 양수, sha256은 소문자 16진 64자여야 한다", async () => {
    await expect(makeBlob({ size: 0 })).rejects.toThrow(/file_blobs_size_positive/);
    await expect(makeBlob({ sha256: "A".repeat(64) })).rejects.toThrow(/file_blobs_sha256_format/);
    await expect(makeBlob({ sha256: "a".repeat(63) })).rejects.toThrow(/file_blobs_sha256_format/);
  });

  it("storage_key는 유일하다", async () => {
    const blob = await makeBlob();
    await expect(
      db.fileBlob.create({
        data: { storageKey: blob.storageKey, originalName: "b.pdf", mime: "application/pdf", size: 1, sha256: "c".repeat(64), createdByTeacherId: world.teacherA.id },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
});

describe("material_files", () => {
  const file = async (data: { kind: "pdf" | "hwp" | "docx" | "xlsx" | "video_link" | "gdoc_link" | "video" | "other"; blobId?: string; externalUrl?: string; linkPublic?: boolean }) =>
    db.materialFile.create({ data: { materialId: (await makeMaterial()).id, title: "첨부", ...data } });

  it("kind는 여덟 값이다", async () => {
    const rows = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'material_file_kind' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(["pdf", "hwp", "docx", "xlsx", "video_link", "gdoc_link", "video", "other"]);
  });

  it("저장 파일 종류는 blob_id만, 링크 종류는 external_url만 가진다(CHECK material_files_target_by_kind)", async () => {
    const blob = await makeBlob();
    await expect(file({ kind: "pdf", blobId: blob.id })).resolves.toBeTruthy();
    await expect(file({ kind: "video_link", externalUrl: "https://www.youtube.com/watch?v=abcdefghijk" })).resolves.toBeTruthy();
    await expect(file({ kind: "gdoc_link", externalUrl: "https://docs.google.com/document/d/abc/preview" })).resolves.toBeTruthy();

    await expect(file({ kind: "pdf" })).rejects.toThrow(/material_files_target_by_kind/);
    await expect(file({ kind: "pdf", blobId: blob.id, externalUrl: "https://example.test/x" })).rejects.toThrow(/material_files_target_by_kind/);
    await expect(file({ kind: "video_link" })).rejects.toThrow(/material_files_target_by_kind/);
    await expect(file({ kind: "gdoc_link", blobId: blob.id })).rejects.toThrow(/material_files_target_by_kind/);
    await expect(file({ kind: "video_link", blobId: blob.id, externalUrl: "https://vimeo.com/1" })).rejects.toThrow(/material_files_target_by_kind/);
  });

  it("link_public은 구글 문서 링크에만 값이 있다(CHECK material_files_link_public_gdoc_only)", async () => {
    const blob = await makeBlob();
    await expect(file({ kind: "gdoc_link", externalUrl: "https://docs.google.com/document/d/abc/preview", linkPublic: true })).resolves.toMatchObject({ linkPublic: true });
    await expect(file({ kind: "pdf", blobId: blob.id, linkPublic: true })).rejects.toThrow(/material_files_link_public_gdoc_only/);
    await expect(file({ kind: "video_link", externalUrl: "https://vimeo.com/1", linkPublic: false })).rejects.toThrow(/material_files_link_public_gdoc_only/);
    expect((await file({ kind: "gdoc_link", externalUrl: "https://docs.google.com/document/d/abc/preview" })).linkPublic).toBeNull();
  });

  it("없는 blob_id는 FK로 거부된다", async () => {
    await expect(file({ kind: "pdf", blobId: "00000000-0000-4000-8000-000000000002" })).rejects.toMatchObject({ code: "P2003" });
  });
});

describe("problem_images · blob 참조 수는 참조 표의 행 수다 (ADR 0018)", () => {
  const problemWithImage = async (blobId?: string, field: "body" | "answer" | "solution" = "body") => {
    const problem = await makeProblem((await makeUnit()).id);
    const blob = blobId ? { id: blobId } : await makeBlob({ mime: "image/png" });
    await db.problemImage.create({ data: imageRef(problem.id, blob.id, field) });
    return { problem, blobId: blob.id };
  };

  it("problem_image_field는 body·answer·solution 세 값이다", async () => {
    const rows = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'problem_image_field' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(["body", "answer", "solution"]);
  });

  it("기본 키는 (problem_id, blob_id, field)라 같은 그림을 다른 칸에 쓰는 것은 되고 같은 칸의 중복은 거부된다", async () => {
    const { problem, blobId } = await problemWithImage();
    await expect(db.problemImage.create({ data: imageRef(problem.id, blobId, "body") })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.problemImage.create({ data: imageRef(problem.id, blobId, "solution") })).resolves.toBeTruthy();
  });

  it("blob → problem_images는 RESTRICT: 참조되는 동안 blob 행을 직접 지울 수 없다", async () => {
    const { blobId } = await problemWithImage();
    await expect(db.fileBlob.delete({ where: { id: blobId } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("problem → problem_images는 CASCADE: 문항을 지우면 참조 행만 사라지고 blob 행은 남는다", async () => {
    const { problem, blobId } = await problemWithImage();
    await db.problem.delete({ where: { id: problem.id } });
    expect(await db.problemImage.count({ where: { problemId: problem.id } })).toBe(0);
    expect(await db.fileBlob.count({ where: { id: blobId } })).toBe(1);
  });

  it("없는 문항·없는 blob 참조는 FK로 거부된다", async () => {
    const { problem, blobId } = await problemWithImage();
    const missing = "00000000-0000-4000-8000-000000000003";
    await expect(db.problemImage.create({ data: imageRef(missing, blobId, "answer") })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.problemImage.create({ data: imageRef(problem.id, missing, "answer") })).rejects.toMatchObject({ code: "P2003" });
  });

  it("마지막 참조를 지운 같은 트랜잭션의 조건부 삭제는 blob 행을 지우고 저장 키를 돌려준다", async () => {
    const { problem, blobId } = await problemWithImage();
    const blob = await db.fileBlob.findUniqueOrThrow({ where: { id: blobId } });
    const deleted = await db.$transaction(async (tx) => {
      await tx.problem.delete({ where: { id: problem.id } }); // 참조 행은 CASCADE로 함께 사라진다
      return tx.$queryRaw<{ storage_key: string }[]>`
        DELETE FROM file_blobs f WHERE f.id = ${blobId}::uuid
          AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
          AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
        RETURNING f.storage_key`;
    });
    expect(deleted).toEqual([{ storage_key: blob.storageKey }]);
    expect(await db.fileBlob.count({ where: { id: blobId } })).toBe(0);
  });

  it("다른 참조가 남아 있으면 조건부 삭제는 아무것도 지우지 않는다 (문항 둘, 또는 자료 첨부와 문항)", async () => {
    const first = await problemWithImage();
    const second = await makeProblem((await makeUnit()).id);
    await db.problemImage.create({ data: imageRef(second.id, first.blobId, "answer") });
    await db.problem.delete({ where: { id: first.problem.id } });
    expect(await releaseBlob(db, first.blobId)).toEqual([]);
    expect(await db.fileBlob.count({ where: { id: first.blobId } })).toBe(1);

    await db.problem.delete({ where: { id: second.id } });
    const shared = await makeBlob();
    const material = await makeMaterial();
    await db.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "pdf", blobId: shared.id } });
    const problem = await makeProblem((await makeUnit()).id);
    await db.problemImage.create({ data: imageRef(problem.id, shared.id) });
    await db.problem.delete({ where: { id: problem.id } });
    expect(await releaseBlob(db, shared.id)).toEqual([]); // 자료 첨부가 아직 가리킨다
    await db.materialFile.deleteMany({ where: { materialId: material.id } });
    expect(await releaseBlob(db, shared.id)).toHaveLength(1);
  });

  it("삭제된 blob에 참조를 추가하면 FK 위반이다 (24시간 뒤 정리된 blob을 참조해 저장하는 경우)", async () => {
    const blob = await makeBlob({ mime: "image/png" });
    expect(await releaseBlob(db, blob.id)).toHaveLength(1);
    const problem = await makeProblem((await makeUnit()).id);
    await expect(db.problemImage.create({ data: imageRef(problem.id, blob.id) })).rejects.toMatchObject({ code: "P2003" });
    const material = await makeMaterial();
    await expect(db.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "pdf", blobId: blob.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("고아 blob 정리: 24시간이 지났고 참조가 없는 행만 한 문장으로 지운다", async () => {
    const orphanOld = await makeBlob();
    const orphanNew = await makeBlob();
    const referencedOld = await makeBlob({ mime: "image/png" });
    const problem = await makeProblem((await makeUnit()).id);
    await db.problemImage.create({ data: imageRef(problem.id, referencedOld.id) });
    const old = new Date(Date.now() - 25 * 3_600_000);
    await db.fileBlob.updateMany({ where: { id: { in: [orphanOld.id, referencedOld.id] } }, data: { createdAt: old } });

    // worker의 정리 문장(ADR 0018): 후보를 SKIP LOCKED로 잠그고, 같은 문장 안에서 참조를 다시 확인한 행만 지운다.
    const swept = await db.$queryRaw<{ id: string }[]>`
      WITH c AS (
        SELECT f.id FROM file_blobs f WHERE f.created_at < now() - interval '24 hours'
          AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
          AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
        FOR UPDATE SKIP LOCKED)
      DELETE FROM file_blobs f WHERE f.id IN (SELECT id FROM c)
        AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
      RETURNING f.id`;
    expect(swept).toEqual([{ id: orphanOld.id }]);
    expect(await db.fileBlob.count({ where: { id: { in: [orphanNew.id, referencedOld.id] } } })).toBe(2);
  });

  // 경합: 두 트랜잭션을 실제로 겹쳐 실행한다. 참조 추가의 FK 검사(KEY SHARE)와 blob 삭제의 행 잠금은 서로를 기다리므로
  // 어느 쪽이 먼저든 끊어진 참조(참조 행은 있는데 blob이 없음)는 생기지 않는다.
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  async function waitUntilSomeoneWaitsForALock(): Promise<boolean> {
    for (let i = 0; i < 100; i++) {
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (n > 0) return true;
      await sleep(50);
    }
    return false;
  }
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };
  const danglingRefs = async () =>
    Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM problem_images p WHERE NOT EXISTS (SELECT 1 FROM file_blobs f WHERE f.id = p.blob_id)`)[0].n);

  it("경합 1: 다른 참조를 지우는 트랜잭션이 blob을 해제하려는 동안 새 참조가 커밋되면, 해제는 0행으로 끝나고 오류 없이 커밋된다", async () => {
    // 문항 A가 blob의 유일한 참조다. 삭제 쪽은 A의 참조를 지우고 blob을 해제하려 하고, 그 사이 추가 쪽이 문항 B의 새 참조를 커밋한다.
    const blob = await makeBlob({ mime: "image/png" });
    const unit = await makeUnit();
    const problemA = await makeProblem(unit.id);
    const problemB = await makeProblem(unit.id, { difficulty: "mid" });
    await db.problemImage.create({ data: imageRef(problemA.id, blob.id) });
    const inserted = gate();
    const commit = gate();
    const adder = db.$transaction(
      async (tx) => {
        await tx.problemImage.create({ data: imageRef(problemB.id, blob.id) });
        inserted.open();
        await commit.opened;
      },
      { timeout: 20_000 },
    );
    await inserted.opened;
    const deleter = db
      .$transaction(
        async (tx) => {
          await tx.problemImage.delete({ where: { problemId_blobId_field: imageRef(problemA.id, blob.id) } });
          return releaseBlob(tx, blob.id);
        },
        { timeout: 20_000 },
      )
      .then(
        (rows) => ({ rows, error: undefined as unknown }),
        (error: unknown) => ({ rows: undefined as unknown, error }),
      );
    expect(await waitUntilSomeoneWaitsForALock(), "경합이 만들어지지 않았다(잠금 대기가 없다)").toBe(true);
    commit.open();
    await adder;
    const result = await deleter;
    expect(result.error, "해제 절차가 오류로 트랜잭션을 중단시켰다").toBeUndefined();
    expect(result.rows).toEqual([]);
    expect(await db.problemImage.count({ where: { problemId: problemA.id } })).toBe(0); // 삭제 쪽의 커밋은 성공했다
    expect(await db.problemImage.count({ where: { problemId: problemB.id, blobId: blob.id } })).toBe(1);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(1);
    expect(await danglingRefs()).toBe(0);
  });

  it("경합 3: 마지막 두 참조를 두 트랜잭션이 동시에 지우면 blob은 정확히 한 번 지워지고 고아가 남지 않는다", async () => {
    const blob = await makeBlob({ mime: "image/png" });
    const unit = await makeUnit();
    const problemA = await makeProblem(unit.id);
    const problemB = await makeProblem(unit.id, { difficulty: "mid" });
    await db.problemImage.createMany({ data: [imageRef(problemA.id, blob.id), imageRef(problemB.id, blob.id)] });
    const bothDeleted = gate();
    const firstReleased = gate();
    const commitFirst = gate();
    let refsDeleted = 0;
    const deleteRef = async (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], problemId: string) => {
      await tx.problemImage.delete({ where: { problemId_blobId_field: imageRef(problemId, blob.id) } });
      if (++refsDeleted === 2) bothDeleted.open();
      await bothDeleted.opened; // 둘 다 자기 참조를 지운 상태(서로 아직 커밋 전)에서 해제를 시도한다
    };
    // 첫째: 해제를 먼저 시도하고(상대의 참조 삭제가 아직 안 보이므로 0행) 커밋 전에 머문다.
    const first = db.$transaction(
      async (tx) => {
        await deleteRef(tx, problemA.id);
        const rows = await releaseBlob(tx, blob.id);
        firstReleased.open();
        await commitFirst.opened;
        return rows;
      },
      { timeout: 20_000 },
    );
    // 둘째: 첫째의 해제가 끝난 뒤 시도한다. 잠금 절차가 있으면 첫째의 커밋을 기다렸다가 새 스냅숏에서 blob을 지운다.
    const second = db.$transaction(
      async (tx) => {
        await deleteRef(tx, problemB.id);
        await firstReleased.opened;
        return releaseBlob(tx, blob.id);
      },
      { timeout: 20_000 },
    );
    const secondSettled = second.then(() => undefined, () => undefined);
    await firstReleased.opened;
    await Promise.race([secondSettled, waitUntilSomeoneWaitsForALock()]);
    commitFirst.open();
    const [firstRows, secondRows] = await Promise.all([first, second]);
    expect(firstRows.length + secondRows.length, "blob은 정확히 한 번만 지워진다").toBe(1);
    expect(await db.fileBlob.count({ where: { id: blob.id } }), "고아 blob이 남았다").toBe(0);
    expect(await db.problemImage.count({ where: { blobId: blob.id } })).toBe(0);
  });

  it("경합 2: 해제 절차가 먼저 blob을 지우고 커밋 전이면, 그 blob에 참조를 추가하는 쪽이 FK 위반으로 실패한다 (409)", async () => {
    const blob = await makeBlob({ mime: "image/png" });
    const problem = await makeProblem((await makeUnit()).id);
    const deleted = gate();
    const commit = gate();
    const deleter = db.$transaction(
      async (tx) => {
        const rows = await releaseBlob(tx, blob.id);
        deleted.open();
        await commit.opened;
        return rows;
      },
      { timeout: 20_000 },
    );
    await deleted.opened;
    const adder = db.problemImage.create({ data: imageRef(problem.id, blob.id) }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(await waitUntilSomeoneWaitsForALock(), "경합이 만들어지지 않았다(잠금 대기가 없다)").toBe(true);
    commit.open();
    expect(await deleter).toHaveLength(1);
    expect(await adder).toMatchObject({ code: "P2003" });
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(0);
    expect(await db.problemImage.count({ where: { problemId: problem.id } })).toBe(0);
    expect(await danglingRefs()).toBe(0);
  });
});

describe("기본값", () => {
  it("자료: 비공개·고정 아님·본문 빈 문자열, 시각 열은 서버가 채운다", async () => {
    const material = await makeMaterial();
    expect(material).toMatchObject({ published: false, pinned: false, bodyMd: "", copiedFromId: null });
    expect(material.createdAt).toBeInstanceOf(Date);
    expect(material.updatedAt).toBeInstanceOf(Date);
  });

  it("소단원: 난이도별 해설 공개는 모두 false다", async () => {
    expect(await makeUnit()).toMatchObject({ solutionVisibleLow: false, solutionVisibleMid: false, solutionVisibleHigh: false });
  });

  it("문항: 비공개, 정답·해설은 빈 문자열이고 난이도는 low·mid·high만 된다", async () => {
    const problem = await makeProblem((await makeUnit()).id);
    expect(problem).toMatchObject({ published: false, answerMd: "", solutionMd: "", sort: 0 });
    await expect(
      db.$executeRawUnsafe(`INSERT INTO problems (unit_id, difficulty, body_md) VALUES ('${problem.unitId}', 'extreme', 'x')`),
    ).rejects.toThrow(/problem_difficulty/);
  });
});
