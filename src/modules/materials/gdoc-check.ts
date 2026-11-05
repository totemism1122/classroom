import { HttpError } from "@/lib/errors";
import { checkLocked, limitTarget, recordFailure, type LimitRule } from "@/modules/auth/rate-limit";
import { gdocPreviewUrl, type GdocRef } from "./links";

// 구글 문서 공개 검사(ADR 0018 4절): 이 앱이 서버에서 보내는 유일한 외부 요청(Claude API 제외).
//  - 호스트·경로는 gdocPreviewUrl이 종류·ID(정규식 통과분)로 만든다. 사용자 URL은 fetch에 들어가지 않는다(SSRF).
//  - HEAD 한 번, 리다이렉트는 따라가지 않는다(redirect: "manual"), 시간 제한 5초.
//  - 200 → 공개(true). 3xx(로그인 화면으로 가는 비공개 문서)·401·403·404 → false. 그 밖(시간 초과·네트워크 오류·5xx·429 …) → null(검사 불가: 저장은 허용하고 교사에게 확인 안내).
//  - 교사가 링크를 저장하거나 "다시 확인"을 누를 때만 부른다. 학생이 자료를 여는 요청에서는 부르지 않는다.

export const GDOC_CHECK_TIMEOUT_MS = 5000;

/** fetch의 이 용도에 필요한 모양만. 시험이 바꿔 끼운다. */
export type HeadFetch = (
  url: string,
  init: { method: "HEAD"; redirect: "manual"; cache: "no-store"; signal: AbortSignal },
) => Promise<{ status: number }>;

export async function checkGdocPublic(ref: GdocRef, options: { fetch?: HeadFetch; timeoutMs?: number } = {}): Promise<boolean | null> {
  const url = gdocPreviewUrl(ref); // 종류·ID를 다시 검사한다(잘못된 값이면 요청을 만들지 않고 던진다)
  const doFetch: HeadFetch = options.fetch ?? ((target, init) => fetch(target, init));
  try {
    const { status } = await doFetch(url, {
      method: "HEAD",
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(options.timeoutMs ?? GDOC_CHECK_TIMEOUT_MS),
    });
    if (status === 200) return true;
    if ((status >= 300 && status < 400) || status === 401 || status === 403 || status === 404) return false;
    return null;
  } catch {
    return null; // 시간 초과·네트워크 오류
  }
}

/** 교사별 분당 20회(저장·다시 확인 합산). 넘으면 저장은 검사만 건너뛰고(null), 다시 확인은 429다. */
export const GDOC_CHECK_RULE: LimitRule = { max: 20, windowMs: 60_000, lockMs: 60_000 };

/** 검사 한 번을 교사의 분당 한도에서 센다. 한도를 넘었으면 기다릴 초를 돌려준다. */
export async function takeGdocCheck(teacherId: string, at: Date): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const target = limitTarget("teacher:gdoc-check", teacherId, GDOC_CHECK_RULE, "gdoc-check");
  const [used] = await recordFailure([target], at);
  if (used.failCount <= GDOC_CHECK_RULE.max) return { allowed: true };
  const wait = await checkLocked([target], at);
  return { allowed: false, retryAfterSeconds: wait?.retryAfterSeconds ?? GDOC_CHECK_RULE.lockMs / 1000 };
}

export const tooManyChecks = (retryAfterSeconds: number) =>
  new HttpError(429, "공개 여부 확인을 너무 자주 했습니다. 잠시 후 다시 시도해 주세요.", "too_many_checks", { "Retry-After": String(retryAfterSeconds) });
