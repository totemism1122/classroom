-- ADR 0014: 교사 여러 명. assistant(보조교사)는 폐기하고 값 이름을 teacher로 바꾼다.
ALTER TYPE "teacher_role" RENAME VALUE 'assistant' TO 'teacher';

-- 기본값은 가장 약한 역할이다. owner는 scripts/create-teacher.ts가 명시해서 만든다.
ALTER TABLE "teachers" ALTER COLUMN "role" SET DEFAULT 'teacher';

-- AlterTable
ALTER TABLE "teachers" ADD COLUMN     "must_change_password" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "temp_password_expires_at" TIMESTAMPTZ(3),
ADD COLUMN     "totp_pending_secret_enc" TEXT,
ADD COLUMN     "disabled_at" TIMESTAMPTZ(3);
