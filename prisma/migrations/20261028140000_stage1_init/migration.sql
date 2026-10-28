-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "teacher_role" AS ENUM ('owner', 'assistant');

-- CreateEnum
CREATE TYPE "student_status" AS ENUM ('active', 'inactive');

-- CreateEnum
CREATE TYPE "actor_type" AS ENUM ('student', 'teacher', 'system');

-- CreateTable
CREATE TABLE "teachers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "totp_secret_enc" TEXT,
    "totp_enabled_at" TIMESTAMPTZ(3),
    "role" "teacher_role" NOT NULL DEFAULT 'owner',

    CONSTRAINT "teachers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "school_years" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "year" INTEGER NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "read_only" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "school_years_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "courses" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_year_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "subject" TEXT NOT NULL,
    "grade" INTEGER NOT NULL,
    "class_no" INTEGER NOT NULL,
    "remember_enabled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "courses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "students" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT,
    "code_hash" TEXT NOT NULL,
    "code_issued_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "student_status" NOT NULL DEFAULT 'active',

    CONSTRAINT "students_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "token_hash" TEXT NOT NULL,
    "student_id" UUID,
    "teacher_id" UUID,
    "mfa_pending" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "remember_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "student_id" UUID NOT NULL,
    "selector" TEXT NOT NULL,
    "validator_hash" TEXT NOT NULL,
    "prev_validator_hash" TEXT,
    "device_label" TEXT,
    "last_used_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "hard_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "remember_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "login_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "key" TEXT NOT NULL,
    "fail_count" INTEGER NOT NULL DEFAULT 0,
    "window_started_at" TIMESTAMPTZ(3) NOT NULL,
    "locked_until" TIMESTAMPTZ(3),

    CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "teacher_id" UUID NOT NULL,
    "course_id" UUID,
    "student_id" UUID,
    "kind" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" "actor_type" NOT NULL,
    "actor_id" UUID,
    "course_id" UUID,
    "action" TEXT NOT NULL,
    "target" TEXT,
    "meta" JSONB,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "teachers_email_key" ON "teachers"("email");

-- CreateIndex
CREATE UNIQUE INDEX "school_years_year_key" ON "school_years"("year");

-- CreateIndex
CREATE INDEX "courses_teacher_id_idx" ON "courses"("teacher_id");

-- CreateIndex
CREATE UNIQUE INDEX "courses_school_year_id_subject_grade_class_no_key" ON "courses"("school_year_id", "subject", "grade", "class_no");

-- CreateIndex
CREATE UNIQUE INDEX "students_code_hash_key" ON "students"("code_hash");

-- CreateIndex
CREATE UNIQUE INDEX "students_course_id_number_key" ON "students"("course_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_student_id_idx" ON "sessions"("student_id");

-- CreateIndex
CREATE INDEX "sessions_teacher_id_idx" ON "sessions"("teacher_id");

-- CreateIndex
CREATE UNIQUE INDEX "remember_tokens_selector_key" ON "remember_tokens"("selector");

-- CreateIndex
CREATE INDEX "remember_tokens_student_id_idx" ON "remember_tokens"("student_id");

-- CreateIndex
CREATE UNIQUE INDEX "login_attempts_key_key" ON "login_attempts"("key");

-- CreateIndex
CREATE INDEX "notifications_teacher_id_read_at_idx" ON "notifications"("teacher_id", "read_at");

-- CreateIndex
CREATE INDEX "notifications_student_id_idx" ON "notifications"("student_id");

-- CreateIndex
CREATE INDEX "notifications_course_id_idx" ON "notifications"("course_id");

-- CreateIndex
CREATE INDEX "audit_log_course_id_created_at_idx" ON "audit_log"("course_id", "created_at");

-- AddForeignKey
ALTER TABLE "courses" ADD CONSTRAINT "courses_school_year_id_fkey" FOREIGN KEY ("school_year_id") REFERENCES "school_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courses" ADD CONSTRAINT "courses_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "students" ADD CONSTRAINT "students_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remember_tokens" ADD CONSTRAINT "remember_tokens_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddCheck: Prisma 스키마로 표현할 수 없는 제약 (ADR 0009)
-- 세션은 학생 세션 또는 교사 세션 중 정확히 하나
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owner_exactly_one"
  CHECK (("student_id" IS NULL) <> ("teacher_id" IS NULL));
-- TOTP 전 단계(mfa_pending)는 교사 세션에만 있다
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_mfa_requires_teacher"
  CHECK (NOT "mfa_pending" OR "teacher_id" IS NOT NULL);
ALTER TABLE "school_years" ADD CONSTRAINT "school_years_starts_before_ends"
  CHECK ("starts_on" < "ends_on");
ALTER TABLE "students" ADD CONSTRAINT "students_number_positive"
  CHECK ("number" > 0);
ALTER TABLE "courses" ADD CONSTRAINT "courses_grade_positive"
  CHECK ("grade" > 0);
ALTER TABLE "courses" ADD CONSTRAINT "courses_class_no_positive"
  CHECK ("class_no" > 0);
ALTER TABLE "remember_tokens" ADD CONSTRAINT "remember_tokens_expiry_order"
  CHECK ("expires_at" <= "hard_expires_at");
ALTER TABLE "login_attempts" ADD CONSTRAINT "login_attempts_fail_count_nonneg"
  CHECK ("fail_count" >= 0);
ALTER TABLE "teachers" ADD CONSTRAINT "teachers_email_lowercase"
  CHECK ("email" = lower("email"));
