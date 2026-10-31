import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireMfaPending } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { clientIp, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, readSessionToken } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE, deviceCookieHeader } from "@/modules/auth/teacher-device";
import { finishTeacherSetup } from "@/modules/auth/teacher-setup";

// 첫 로그인 설정 2단계: 새 비밀번호 + TOTP 6자리. 모두 맞으면 비밀번호·TOTP를 확정하고 정식 세션으로 승격한다.
export const POST = apiRoute(async (req: Request) => {
  const { teacherId, sessionId } = await requireMfaPending();
  const body = await readAuthJson(req);
  if (typeof body.newPassword !== "string" || typeof body.code !== "string" || body.code === "") {
    throw new HttpError(400, "새 비밀번호와 인증 코드를 입력해 주세요.", "invalid_request");
  }
  if (body.trustDevice !== undefined && typeof body.trustDevice !== "boolean") {
    throw new HttpError(400, "요청 형식이 올바르지 않습니다.", "invalid_request");
  }
  const sessionToken = await readSessionToken();
  if (!sessionToken) throw new HttpError(401, "로그인이 필요합니다.");

  const result = await finishTeacherSetup({
    teacherId,
    sessionId,
    sessionToken,
    newPassword: body.newPassword,
    code: body.code,
    ip: clientIp(req.headers.get("x-forwarded-for")),
    deviceCookie: parseCookieHeader(req.headers.get("cookie")).get(TEACHER_DEVICE_COOKIE)?.value,
    trustDevice: body.trustDevice === true,
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    at: now(),
  });

  switch (result.kind) {
    case "locked":
      return errorResponse(429, "too_many_attempts", "시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.", {
        "Retry-After": String(result.retryAfterSeconds),
      });
    case "expired":
      return errorResponse(401, "invalid_credentials", "임시 비밀번호가 만료되었습니다. 관리자에게 다시 발급을 요청해 주세요.");
    case "not_required":
      throw new HttpError(403, "첫 로그인 설정이 필요하지 않습니다.", "setup_not_required");
    case "no_pending":
      throw new HttpError(409, "인증 앱 등록을 먼저 시작해 주세요.", "setup_not_started");
    case "stale":
      throw new HttpError(409, "등록 정보가 바뀌었습니다. 인증 앱 등록을 다시 시작해 주세요.", "setup_changed");
    case "policy":
      throw new HttpError(400, result.message, "invalid_password");
    case "invalid":
      return errorResponse(401, "invalid_totp", "인증 코드를 다시 확인해 주세요.");
    case "ok": {
      const res = Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
      const deviceHeader = deviceCookieHeader(result.deviceAction);
      if (deviceHeader) res.headers.append("Set-Cookie", deviceHeader);
      return res;
    }
  }
});
