-- 끝난 로그인 세션·「이 기기 기억」 정리(ADR 0023 4절, 0030, 이슈 216). worker 계정은 sessions·remember_tokens에 권한이 없고
-- 아래 두 함수만 실행한다(EXECUTE는 scripts/db-roles.ts가 worker에게만 준다). 만료 또는 폐기한 때(이른 쪽, LEAST는 NULL을 무시)가
-- 30일보다 오래된 행을 batch개까지 지우고 지운 수만 돌려준다. 기준 시각은 함수 안에서 30일 이전으로 묶는다: 호출자는 더 이르게만 할 수 있어
-- 살아 있는 행은 어떤 인자로도 지워지지 않는다. remember의 절대 만료는 따로 보지 않는다(DB 제약 expires_at <= hard_expires_at).
CREATE FUNCTION public.cleanup_ended_sessions(cutoff timestamptz, batch int)
RETURNS int
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH d AS (
    DELETE FROM sessions WHERE id IN (
      SELECT id FROM sessions WHERE LEAST(expires_at, revoked_at) < LEAST(cutoff, now() - interval '30 days') LIMIT batch)
    RETURNING 1)
  SELECT count(*)::int FROM d
$$;

CREATE FUNCTION public.cleanup_ended_remember_tokens(cutoff timestamptz, batch int)
RETURNS int
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH d AS (
    DELETE FROM remember_tokens WHERE id IN (
      SELECT id FROM remember_tokens WHERE LEAST(expires_at, revoked_at) < LEAST(cutoff, now() - interval '30 days') LIMIT batch)
    RETURNING 1)
  SELECT count(*)::int FROM d
$$;

REVOKE ALL ON FUNCTION public.cleanup_ended_sessions(timestamptz, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_ended_remember_tokens(timestamptz, int) FROM PUBLIC;

-- 로그인 실패·횟수 제한 기록(login_attempts, 2026-12-29 사용자 결정 90일). 창을 시작한 지 90일이 지나고 잠겨 있지 않은 행을 지운다.
-- 90일은 모든 제한 규칙의 가장 긴 창이라(tests/unit/rate-limit-windows.test.ts) 행이 있든 없든 다음 횟수 세기의 결과가 같다.
-- 인자가 없어 worker는 잠금이나 창 안의 기록을 지울 수 없고 키를 읽지 못한다.
CREATE FUNCTION public.cleanup_stale_login_attempts()
RETURNS int
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH d AS (
    DELETE FROM login_attempts
    WHERE window_started_at <= now() - interval '90 days' AND (locked_until IS NULL OR locked_until <= now())
    RETURNING 1)
  SELECT count(*)::int FROM d
$$;

REVOKE ALL ON FUNCTION public.cleanup_stale_login_attempts() FROM PUBLIC;
