-- 수행평가 과제별 마감(이슈 166, ADR 0027): sheet_templates.due_at과 학생별 연장 표.

-- AlterTable
ALTER TABLE "sheet_templates" ADD COLUMN "due_at" TIMESTAMPTZ(3);

-- 마감은 수행평가에만 둔다
ALTER TABLE "sheet_templates" ADD CONSTRAINT "sheet_templates_due_assessment_only" CHECK ("due_at" IS NULL OR "mode" = 'assessment');

-- CreateTable
CREATE TABLE "sheet_due_extensions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "template_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "until_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sheet_due_extensions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sheet_due_extensions_student_id_idx" ON "sheet_due_extensions"("student_id");

-- CreateIndex
CREATE UNIQUE INDEX "sheet_due_extensions_template_id_student_id_key" ON "sheet_due_extensions"("template_id", "student_id");

-- AddForeignKey
ALTER TABLE "sheet_due_extensions" ADD CONSTRAINT "sheet_due_extensions_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "sheet_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sheet_due_extensions" ADD CONSTRAINT "sheet_due_extensions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
