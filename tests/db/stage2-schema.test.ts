import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { makeCourse, makeStudent, makeTeacher, makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

// 2단계 스키마(ADR 0018): materials · material_files · file_blobs · units · problems · problem_views.
// 삭제 정책(FK)과 CHECK 제약, 기본값을 본다. 마이그레이션은 global-setup이 빈 DB에 적용한다.

let world: World;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});

// 시험이 만든 2단계 행은 시험마다 자식부터 지운다(월드는 남긴다).
beforeEach(async () => {
  await db.problemView.deleteMany();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  await db.materialFile.deleteMany();
  await db.material.deleteMany();
  await db.fileBlob.deleteMany();
});

const columnsOf = async (table: string) =>
  (
    await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`
  ).map((r) => r.column_name).sort();

let blobSeq = 0;
const makeBlob = (overrides: Partial<{ refCount: number; status: "none" | "queued" | "ready" | "failed"; size: number; sha256: string }> = {}) =>
  db.fileBlob.create({
    data: {
      storageKey: `ab/blob-${++blobSeq}-${crypto.randomUUID()}`,
      originalName: "자료.pdf",
      mime: "application/pdf",
      size: overrides.size ?? 1024,
      sha256: overrides.sha256 ?? "a".repeat(64),
      createdByTeacherId: world.teacherA.id,
      ...(overrides.refCount === undefined ? {} : { refCount: overrides.refCount }),
      ...(overrides.status === undefined ? {} : { status: overrides.status }),
    },
  });

const makeMaterial = (courseId = world.courseA.id, extra: { copiedFromId?: string } = {}) =>
  db.material.create({ data: { courseId, title: "1주차 자료", ...extra } });

const makeUnit = (courseId = world.courseA.id, extra: { copiedFromId?: string } = {}) =>
  db.unit.create({ data: { courseId, chapter: "1. 다항식", section: "1-1", title: "다항식의 연산", sort: 1, ...extra } });

const makeProblem = (unitId: string, extra: { copiedFromId?: string; difficulty?: "low" | "mid" | "high" } = {}) =>
  db.problem.create({ data: { unitId, difficulty: extra.difficulty ?? "low", bodyMd: "$1+1$은?", copiedFromId: extra.copiedFromId } });

describe("열 목록", () => {
  it("2단계 표 여섯 개의 열이 ADR 0018과 같다", async () => {
    expect(await columnsOf("materials")).toEqual(
      ["body_md", "copied_from_id", "course_id", "created_at", "id", "pinned", "published", "title", "updated_at"],
    );
    expect(await columnsOf("material_files")).toEqual(
      ["blob_id", "external_url", "id", "kind", "link_public", "material_id", "sort", "title"],
    );
    expect(await columnsOf("file_blobs")).toEqual(
      [
        "created_at", "created_by_teacher_id", "id", "mime", "original_name", "preview_key",
        "ref_count", "sha256", "size", "status", "storage_key",
      ],
    );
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
    const blob = await makeBlob({ refCount: 1 });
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
  it("ref_count 기본값은 0, status 기본값은 none이다", async () => {
    const blob = await makeBlob();
    expect(blob).toMatchObject({ refCount: 0, status: "none", previewKey: null });
    expect(blob.createdAt).toBeInstanceOf(Date);
  });

  it("blob_status는 none·queued·ready·failed 네 값이다", async () => {
    const rows = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'blob_status' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(["none", "queued", "ready", "failed"]);
  });

  it("ref_count는 음수가 될 수 없다", async () => {
    await expect(makeBlob({ refCount: -1 })).rejects.toThrow(/file_blobs_ref_count_nonneg/);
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
