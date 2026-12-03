-- ADR 0024: 4단계 시간표·AI 설정·AI 기록 표 아홉 개와 열거형 셋. 새 표·열거형만 더하고 기존 표는 건드리지 않으므로 빈 DB와 시드된 DB에 같게 적용된다.
-- ai_global 행은 여기서 넣지 않는다(없으면 기본값으로 읽고, 쓸 때 id=1 upsert).

-- CreateEnum
CREATE TYPE "access_tab" AS ENUM ('materials', 'problems', 'portfolio', 'assessment', 'ai');

-- CreateEnum
CREATE TYPE "access_override_mode" AS ENUM ('open', 'closed');

-- CreateEnum
CREATE TYPE "ai_message_role" AS ENUM ('user', 'assistant');

-- CreateTable
CREATE TABLE "access_windows" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "tab" "access_tab" NOT NULL,
    "weekday" INTEGER NOT NULL,
    "start_time" TIME(0) NOT NULL,
    "end_time" TIME(0) NOT NULL,

    CONSTRAINT "access_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_overrides" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "tab" "access_tab" NOT NULL,
    "on_date" DATE NOT NULL,
    "mode" "access_override_mode" NOT NULL,

    CONSTRAINT "access_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manual_opens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "tab" "access_tab" NOT NULL,
    "until_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manual_opens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "school_closures" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_year_id" UUID NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "title" TEXT NOT NULL,

    CONSTRAINT "school_closures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_settings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "extra_prompt" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_global" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "budget_stopped_month" DATE,
    "budget_warned_month" DATE,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_global_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_threads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "course_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "entry_id" UUID,
    "problem_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "thread_id" UUID NOT NULL,
    "course_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "role" "ai_message_role" NOT NULL,
    "content" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(10,6) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_usage_daily" (
    "on_date" DATE NOT NULL,
    "cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "request_count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_daily_pkey" PRIMARY KEY ("on_date")
);

-- CreateIndex
CREATE UNIQUE INDEX "access_windows_course_id_tab_weekday_start_time_key" ON "access_windows"("course_id", "tab", "weekday", "start_time");

-- CreateIndex
CREATE UNIQUE INDEX "access_overrides_course_id_tab_on_date_key" ON "access_overrides"("course_id", "tab", "on_date");

-- CreateIndex
CREATE UNIQUE INDEX "manual_opens_course_id_tab_key" ON "manual_opens"("course_id", "tab");

-- CreateIndex
CREATE INDEX "school_closures_school_year_id_starts_on_idx" ON "school_closures"("school_year_id", "starts_on");

-- CreateIndex
CREATE UNIQUE INDEX "ai_settings_course_id_key" ON "ai_settings"("course_id");

-- CreateIndex
CREATE INDEX "ai_threads_course_id_created_at_idx" ON "ai_threads"("course_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_threads_student_id_created_at_idx" ON "ai_threads"("student_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_threads_created_at_idx" ON "ai_threads"("created_at");

-- CreateIndex
CREATE INDEX "ai_threads_entry_id_student_id_idx" ON "ai_threads"("entry_id", "student_id");

-- CreateIndex
CREATE INDEX "ai_threads_problem_id_idx" ON "ai_threads"("problem_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_threads_id_course_id_student_id_key" ON "ai_threads"("id", "course_id", "student_id");

-- CreateIndex
CREATE INDEX "ai_messages_thread_id_created_at_idx" ON "ai_messages"("thread_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_messages_student_id_created_at_idx" ON "ai_messages"("student_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_messages_course_id_created_at_idx" ON "ai_messages"("course_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_messages_created_at_idx" ON "ai_messages"("created_at");

-- AddForeignKey
ALTER TABLE "access_windows" ADD CONSTRAINT "access_windows_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_overrides" ADD CONSTRAINT "access_overrides_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manual_opens" ADD CONSTRAINT "manual_opens_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "school_closures" ADD CONSTRAINT "school_closures_school_year_id_fkey" FOREIGN KEY ("school_year_id") REFERENCES "school_years"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_settings" ADD CONSTRAINT "ai_settings_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_threads" ADD CONSTRAINT "ai_threads_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_threads" ADD CONSTRAINT "ai_threads_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_threads" ADD CONSTRAINT "ai_threads_entry_id_student_id_fkey" FOREIGN KEY ("entry_id", "student_id") REFERENCES "sheet_entries"("id", "student_id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ai_threads" ADD CONSTRAINT "ai_threads_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_thread_id_course_id_student_id_fkey" FOREIGN KEY ("thread_id", "course_id", "student_id") REFERENCES "ai_threads"("id", "course_id", "student_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CHECK 제약(Prisma가 표현하지 못한다). 이름은 시험(tests/db/stage4-schema.test.ts)과 1:1이다.
ALTER TABLE "access_windows" ADD CONSTRAINT "access_windows_weekday_range"
  CHECK ("weekday" BETWEEN 0 AND 6);
ALTER TABLE "access_windows" ADD CONSTRAINT "access_windows_start_before_end"
  CHECK ("start_time" < "end_time");

ALTER TABLE "manual_opens" ADD CONSTRAINT "manual_opens_until_after_created"
  CHECK ("until_at" > "created_at");

ALTER TABLE "school_closures" ADD CONSTRAINT "school_closures_range_ordered"
  CHECK ("starts_on" <= "ends_on");
ALTER TABLE "school_closures" ADD CONSTRAINT "school_closures_title_length"
  CHECK (char_length(btrim("title")) BETWEEN 1 AND 60);

ALTER TABLE "ai_settings" ADD CONSTRAINT "ai_settings_extra_prompt_length"
  CHECK (char_length("extra_prompt") <= 2000);

-- 전역 설정은 한 행뿐이다. 달 값은 KST 달의 1일 날짜다(자동 재개는 이 값이 이번 달과 같은지 비교한다).
ALTER TABLE "ai_global" ADD CONSTRAINT "ai_global_singleton"
  CHECK ("id" = 1);
ALTER TABLE "ai_global" ADD CONSTRAINT "ai_global_warned_month_first_day"
  CHECK ("budget_warned_month" IS NULL OR EXTRACT(DAY FROM "budget_warned_month") = 1);
ALTER TABLE "ai_global" ADD CONSTRAINT "ai_global_stopped_month_first_day"
  CHECK ("budget_stopped_month" IS NULL OR EXTRACT(DAY FROM "budget_stopped_month") = 1);

ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_content_length"
  CHECK (char_length("content") BETWEEN 1 AND 20000);
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_tokens_nonneg"
  CHECK ("input_tokens" >= 0 AND "output_tokens" >= 0);
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_cost_nonneg"
  CHECK ("cost_usd" >= 0);

ALTER TABLE "ai_usage_daily" ADD CONSTRAINT "ai_usage_daily_nonneg"
  CHECK ("cost_usd" >= 0 AND "request_count" >= 0);
