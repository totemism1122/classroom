-- ADR 0021: 교사 2차 인증(TOTP) 제거.

-- 1. 가장 먼저: 비밀번호만 통과한(mfa_pending) 세션 행을 지운다.
--    열을 지운 뒤에는 이 행이 "비밀번호만 통과한" 세션인지 구별할 수 없어, 남겨 두면 정식 교사 세션으로 승격된다.
DELETE FROM "sessions" WHERE "mfa_pending";

-- 2. 신뢰 기기 표시(ADR 0017)의 세대 표지: totp_enabled_at 대신 비밀번호가 바뀐 시각을 쓴다.
--    기존 교사는 totp_enabled_at으로 채워 이미 발급된 표시가 그대로 유효하다(TOTP를 등록하지 않은 교사는 표시가 없다).
ALTER TABLE "teachers" ADD COLUMN "password_changed_at" TIMESTAMPTZ(3);
UPDATE "teachers" SET "password_changed_at" = COALESCE("totp_enabled_at", now());
ALTER TABLE "teachers" ALTER COLUMN "password_changed_at" SET NOT NULL,
ALTER COLUMN "password_changed_at" SET DEFAULT now();

-- 3. mfa_pending 제약·열 삭제
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_mfa_requires_teacher";
ALTER TABLE "sessions" DROP COLUMN "mfa_pending";

-- 4. TOTP 비밀·등록 시각 삭제(저장된 비밀은 여기서 폐기된다. 되돌릴 수 없다)
ALTER TABLE "teachers" DROP COLUMN "totp_secret_enc",
DROP COLUMN "totp_enabled_at",
DROP COLUMN "totp_pending_secret_enc";
