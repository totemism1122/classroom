-- ADR 0018: 2단계 게시판 표(자료·첨부·저장 파일·소단원·문항·문항 그림 참조·열람 기록). 1단계 표는 건드리지 않고 새 표·열거형만 더하므로 빈 DB와 1단계 DB에 같게 적용된다.

-- CreateEnum
CREATE TYPE "material_file_kind" AS ENUM ('pdf', 'hwp', 'docx', 'xlsx', 'video_link', 'gdoc_link', 'video', 'other');

-- CreateEnum
CREATE TYPE "blob_status" AS ENUM ('none', 'queued', 'ready', 'failed');

-- CreateEnum
CREATE TYPE "problem_difficulty" AS ENUM ('low', 'mid', 'high');

-- CreateEnum
CREATE TYPE "problem_image_field" AS ENUM ('body', 'answer', 'solution');

-- CreateTable
CREATE TABLE "materials" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "copied_from_id" UUID,
    "title" TEXT NOT NULL,
    "body_md" TEXT NOT NULL DEFAULT '',
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "materials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "material_files" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "material_id" UUID NOT NULL,
    "kind" "material_file_kind" NOT NULL,
    "title" TEXT NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "blob_id" UUID,
    "external_url" TEXT,
    "link_public" BOOLEAN,

    CONSTRAINT "material_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_blobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "storage_key" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "preview_key" TEXT,
    "status" "blob_status" NOT NULL DEFAULT 'none',
    "created_by_teacher_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_blobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "units" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "copied_from_id" UUID,
    "chapter" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "solution_visible_low" BOOLEAN NOT NULL DEFAULT false,
    "solution_visible_mid" BOOLEAN NOT NULL DEFAULT false,
    "solution_visible_high" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "problems" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "unit_id" UUID NOT NULL,
    "copied_from_id" UUID,
    "difficulty" "problem_difficulty" NOT NULL,
    "body_md" TEXT NOT NULL,
    "answer_md" TEXT NOT NULL DEFAULT '',
    "solution_md" TEXT NOT NULL DEFAULT '',
    "sort" INTEGER NOT NULL DEFAULT 0,
    "published" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "problems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "problem_images" (
    "problem_id" UUID NOT NULL,
    "blob_id" UUID NOT NULL,
    "field" "problem_image_field" NOT NULL,

    CONSTRAINT "problem_images_pkey" PRIMARY KEY ("problem_id","blob_id","field")
);

-- CreateTable
CREATE TABLE "problem_views" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "problem_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "opened_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dwell_ms" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "problem_views_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "materials_course_id_pinned_created_at_idx" ON "materials"("course_id", "pinned", "created_at");

-- CreateIndex
CREATE INDEX "materials_copied_from_id_idx" ON "materials"("copied_from_id");

-- CreateIndex
CREATE INDEX "material_files_material_id_sort_idx" ON "material_files"("material_id", "sort");

-- CreateIndex
CREATE INDEX "material_files_blob_id_idx" ON "material_files"("blob_id");

-- CreateIndex
CREATE UNIQUE INDEX "file_blobs_storage_key_key" ON "file_blobs"("storage_key");

-- CreateIndex
CREATE INDEX "file_blobs_created_by_teacher_id_idx" ON "file_blobs"("created_by_teacher_id");

-- CreateIndex
CREATE INDEX "units_course_id_sort_idx" ON "units"("course_id", "sort");

-- CreateIndex
CREATE INDEX "units_copied_from_id_idx" ON "units"("copied_from_id");

-- CreateIndex
CREATE INDEX "problems_unit_id_difficulty_sort_idx" ON "problems"("unit_id", "difficulty", "sort");

-- CreateIndex
CREATE INDEX "problems_copied_from_id_idx" ON "problems"("copied_from_id");

-- CreateIndex
CREATE INDEX "problem_images_blob_id_idx" ON "problem_images"("blob_id");

-- CreateIndex
CREATE INDEX "problem_views_problem_id_opened_at_idx" ON "problem_views"("problem_id", "opened_at");

-- CreateIndex
CREATE INDEX "problem_views_student_id_opened_at_idx" ON "problem_views"("student_id", "opened_at");

-- AddForeignKey
ALTER TABLE "materials" ADD CONSTRAINT "materials_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "materials" ADD CONSTRAINT "materials_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "materials"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "material_files" ADD CONSTRAINT "material_files_material_id_fkey" FOREIGN KEY ("material_id") REFERENCES "materials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "material_files" ADD CONSTRAINT "material_files_blob_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_created_by_teacher_id_fkey" FOREIGN KEY ("created_by_teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "units" ADD CONSTRAINT "units_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "units" ADD CONSTRAINT "units_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problems" ADD CONSTRAINT "problems_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problems" ADD CONSTRAINT "problems_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "problems"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_images" ADD CONSTRAINT "problem_images_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_images" ADD CONSTRAINT "problem_images_blob_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_views" ADD CONSTRAINT "problem_views_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_views" ADD CONSTRAINT "problem_views_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddCheck: Prisma 스키마로 표현할 수 없는 제약 (ADR 0018)
-- 저장 파일 종류는 blob_id만, 링크 종류(video_link·gdoc_link)는 external_url만 가진다
ALTER TABLE "material_files" ADD CONSTRAINT "material_files_target_by_kind"
  CHECK (
    CASE WHEN "kind" IN ('video_link', 'gdoc_link')
      THEN "external_url" IS NOT NULL AND "blob_id" IS NULL
      ELSE "blob_id" IS NOT NULL AND "external_url" IS NULL
    END
  );
-- 공개 검사 결과는 구글 문서 링크에만 있다
ALTER TABLE "material_files" ADD CONSTRAINT "material_files_link_public_gdoc_only"
  CHECK ("link_public" IS NULL OR "kind" = 'gdoc_link');
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_size_positive"
  CHECK ("size" > 0);
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_sha256_format"
  CHECK ("sha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "problem_views" ADD CONSTRAINT "problem_views_dwell_ms_nonneg"
  CHECK ("dwell_ms" >= 0);

