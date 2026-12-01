-- ADR 0022: 3단계 시트 엔진 표(템플릿·엔트리·버전·첨부·메모). 새 표·열거형만 더하고 기존 표는 건드리지 않으므로 빈 DB와 시드된 DB에 같게 적용된다.

-- CreateEnum
CREATE TYPE "sheet_mode" AS ENUM ('assessment', 'portfolio');

-- CreateEnum
CREATE TYPE "sheet_entry_status" AS ENUM ('empty', 'draft', 'submitted', 'graded');

-- CreateEnum
CREATE TYPE "entry_version_reason" AS ENUM ('submit', 'reopen', 'periodic');

-- CreateTable
CREATE TABLE "sheet_templates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "copied_from_id" UUID,
    "title" TEXT NOT NULL,
    "mode" "sheet_mode" NOT NULL DEFAULT 'assessment',
    "schema_json" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sheet_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sheet_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "template_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "data_json" JSONB NOT NULL DEFAULT '{}',
    "teacher_json" JSONB NOT NULL DEFAULT '{}',
    "status" "sheet_entry_status" NOT NULL DEFAULT 'empty',
    "version" INTEGER NOT NULL DEFAULT 1,
    "score" DECIMAL(7,2),
    "submitted_at" TIMESTAMPTZ(3),
    "graded_at" TIMESTAMPTZ(3),
    "reopened_at" TIMESTAMPTZ(3),
    "last_saved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sheet_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sheet_entry_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "entry_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "data_json" JSONB NOT NULL,
    "teacher_json" JSONB NOT NULL,
    "status" "sheet_entry_status" NOT NULL,
    "score" DECIMAL(7,2),
    "submitted_at" TIMESTAMPTZ(3),
    "graded_at" TIMESTAMPTZ(3),
    "reason" "entry_version_reason" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sheet_entry_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "entry_attachments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "entry_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "column_key" TEXT NOT NULL,
    "row_id" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "entry_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cell_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "entry_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "row_id" TEXT NOT NULL,
    "column_key" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cell_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sheet_templates_course_id_created_at_idx" ON "sheet_templates"("course_id", "created_at");

-- CreateIndex
CREATE INDEX "sheet_templates_copied_from_id_idx" ON "sheet_templates"("copied_from_id");

-- CreateIndex
CREATE INDEX "sheet_entries_student_id_idx" ON "sheet_entries"("student_id");

-- CreateIndex
CREATE INDEX "sheet_entries_template_id_status_idx" ON "sheet_entries"("template_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_entries_template_id_student_id_key" ON "sheet_entries"("template_id", "student_id");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_entries_id_student_id_key" ON "sheet_entries"("id", "student_id");

-- CreateIndex
CREATE INDEX "sheet_entry_versions_student_id_idx" ON "sheet_entry_versions"("student_id");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_entry_versions_entry_id_version_key" ON "sheet_entry_versions"("entry_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "entry_attachments_storage_key_key" ON "entry_attachments"("storage_key");

-- CreateIndex
CREATE INDEX "entry_attachments_entry_id_row_id_column_key_idx" ON "entry_attachments"("entry_id", "row_id", "column_key");

-- CreateIndex
CREATE INDEX "entry_attachments_student_id_idx" ON "entry_attachments"("student_id");

-- CreateIndex
CREATE INDEX "cell_notes_student_id_idx" ON "cell_notes"("student_id");

-- CreateIndex
CREATE INDEX "cell_notes_teacher_id_idx" ON "cell_notes"("teacher_id");

-- CreateIndex
CREATE UNIQUE INDEX "cell_notes_entry_id_row_id_column_key_key" ON "cell_notes"("entry_id", "row_id", "column_key");

-- AddForeignKey
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_copied_from_id_fkey" FOREIGN KEY ("copied_from_id") REFERENCES "sheet_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "sheet_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_entry_id_student_id_fkey" FOREIGN KEY ("entry_id", "student_id") REFERENCES "sheet_entries"("id", "student_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_entry_id_student_id_fkey" FOREIGN KEY ("entry_id", "student_id") REFERENCES "sheet_entries"("id", "student_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_entry_id_student_id_fkey" FOREIGN KEY ("entry_id", "student_id") REFERENCES "sheet_entries"("id", "student_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CHECK 제약(Prisma가 표현하지 못한다). 이름은 시험(tests/db/stage3-schema.test.ts)과 1:1이다.
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_title_not_blank"
  CHECK (btrim("title") <> '');
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_version_positive"
  CHECK ("version" >= 1);
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_schema_is_object"
  CHECK (jsonb_typeof("schema_json") = 'object');
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_schema_size"
  CHECK (octet_length("schema_json"::text) <= 262144);
-- 열(mode·version)이 기준이고 문서 안의 같은 값은 항상 일치해야 한다(내보내기·복사가 문서만 보고도 자기 자신을 설명한다).
-- 문서에 키가 없으면 ->>가 NULL이라 `=`로는 CHECK가 통과해 버리므로 IS NOT DISTINCT FROM으로 비교한다.
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_schema_mode_matches"
  CHECK ("schema_json"->>'mode' IS NOT DISTINCT FROM "mode"::text);
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_schema_version_matches"
  CHECK ("schema_json"->>'version' IS NOT DISTINCT FROM "version"::text);

ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_version_positive"
  CHECK ("version" >= 1);
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_score_nonneg"
  CHECK ("score" IS NULL OR "score" >= 0);
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_json_objects"
  CHECK (jsonb_typeof("data_json") = 'object' AND jsonb_typeof("teacher_json") = 'object');
-- 클라이언트가 크기를 정하지 못하게 하는 바닥 방어(서비스가 더 좁게 검사한다).
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_json_size"
  CHECK (octet_length("data_json"::text) <= 1048576 AND octet_length("teacher_json"::text) <= 262144);
-- 상태와 시각이 어긋나지 않는다. reopen은 submitted_at·graded_at을 지운다.
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_submitted_at_by_status"
  CHECK (("status" IN ('submitted', 'graded')) = ("submitted_at" IS NOT NULL));
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_graded_at_by_status"
  CHECK (("status" = 'graded') = ("graded_at" IS NOT NULL));
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_saved_at_by_status"
  CHECK ("status" = 'empty' OR "last_saved_at" IS NOT NULL);
ALTER TABLE "sheet_entries" ADD CONSTRAINT "sheet_entries_empty_has_no_input"
  CHECK ("status" <> 'empty' OR "data_json" = '{}'::jsonb);

ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_version_positive"
  CHECK ("version" >= 1);
ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_score_nonneg"
  CHECK ("score" IS NULL OR "score" >= 0);
ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_json_objects"
  CHECK (jsonb_typeof("data_json") = 'object' AND jsonb_typeof("teacher_json") = 'object');
ALTER TABLE "sheet_entry_versions" ADD CONSTRAINT "sheet_entry_versions_json_size"
  CHECK (octet_length("data_json"::text) <= 1048576 AND octet_length("teacher_json"::text) <= 262144);

-- 학생 첨부(ADR 0022 4절): png·jpeg·webp, 5MiB 이하, 저장 키는 교수 자료(file_blobs)와 겹치지 않는 entry/ 아래.
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_mime_image"
  CHECK ("mime" IN ('image/png', 'image/jpeg', 'image/webp'));
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_size_range"
  CHECK ("size" > 0 AND "size" <= 5242880);
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_sha256_format"
  CHECK ("sha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_storage_key_format"
  CHECK ("storage_key" ~ '^entry/[0-9a-f]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_row_id_format"
  CHECK ("row_id" ~ '^[A-Za-z0-9_-]{1,40}$');
-- 열 key 규칙(ADR 0022 1절): schema 검증(#105)과 같은 형식
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_column_key_format"
  CHECK ("column_key" ~ '^[A-Za-z][A-Za-z0-9_]{0,39}$');
ALTER TABLE "entry_attachments" ADD CONSTRAINT "entry_attachments_original_name_length"
  CHECK (char_length("original_name") BETWEEN 1 AND 255);

ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_row_id_format"
  CHECK ("row_id" ~ '^[A-Za-z0-9_-]{1,40}$');
ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_column_key_format"
  CHECK ("column_key" ~ '^[A-Za-z][A-Za-z0-9_]{0,39}$');
ALTER TABLE "cell_notes" ADD CONSTRAINT "cell_notes_body_length"
  CHECK (char_length("body") BETWEEN 1 AND 2000);
