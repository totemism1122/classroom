-- ADR 0039: 관리 교사가 화면에서 바꾸는 AI 한도. null은 서버 기본값(환경변수, 없으면 90·30)이다.
ALTER TABLE "ai_global" ADD COLUMN "monthly_budget_usd" SMALLINT,
ADD COLUMN "student_daily_limit" SMALLINT;

ALTER TABLE "ai_global" ADD CONSTRAINT "ai_global_monthly_budget_range" CHECK ("monthly_budget_usd" BETWEEN 1 AND 90);
ALTER TABLE "ai_global" ADD CONSTRAINT "ai_global_daily_limit_range" CHECK ("student_daily_limit" BETWEEN 1 AND 100);
