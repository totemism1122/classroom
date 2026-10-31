import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireMfaPending } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { clientIp, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, readSessionToken } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE, teacherDeviceCookie } from "@/modules/auth/teacher-device";
import { completeTeacherTotp } from "@/modules/auth/teacher-login";

// 비밀번호를 통과한 mfa_pending 세션만 들어온다. 성공하면 정식 교사 세션(8시간)으로 바꿔 준다.
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireMfaPending();
  const body = await readAuthJson(req);
  if (typeof body.code !== "string" || body.code === "") throw new HttpError(400, "인증 코드를 입력해 주세요.", "invalid_request");
  const sessionToken = await readSessionToken();
  if (!sessionToken) throw new HttpError(401, "로그인이 필요합니다.");

  const result = await completeTeacherTotp({
    teacherId,
    sessionToken,
    code: body.code,
    ip: clientIp(req.headers.get("x-forwarded-for")),
    deviceCookie: parseCookieHeader(req.headers.get("cookie")).get(TEACHER_DEVICE_COOKIE)?.value,
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    at: now(),
  });

  if (result.kind === "locked") {
    return errorResponse(429, "too_many_attempts", "시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.", {
      "Retry-After": String(result.retryAfterSeconds),
    });
  }
  if (result.kind === "setup_required") throw new HttpError(403, "첫 로그인 설정을 먼저 마쳐 주세요.", "setup_required");
  if (result.kind === "invalid") return errorResponse(401, "invalid_totp", "인증 코드를 다시 확인해 주세요.");

  const res = Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
  // 정식 로그인을 마친 기기의 신뢰 표시 (발급 상한을 넘었으면 없음, ADR 0017)
  if (result.deviceMark) res.headers.append("Set-Cookie", teacherDeviceCookie(result.deviceMark));
  return res;
});
