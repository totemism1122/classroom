import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { requirePasswordChange } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { parseCookieHeader } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE, deviceCookieHeader } from "@/modules/auth/teacher-device";
import { changeTemporaryPassword } from "@/modules/auth/teacher-password";

// 임시 비밀번호 교체(ADR 0021): 교체 전 교사(must_change_password)만 들어온다. 성공하면 이 교사의 세션을 모두 폐기하고 새 정식 세션(8시간)을 준다.
export const POST = apiRoute(async (req: Request) => {
  const { teacherId, sessionId } = await requirePasswordChange();
  const body = await readAuthJson(req);
  if (typeof body.newPassword !== "string") throw new HttpError(400, "새 비밀번호를 입력해 주세요.", "invalid_request");
  if (body.trustDevice !== undefined && typeof body.trustDevice !== "boolean") {
    throw new HttpError(400, "요청 형식이 올바르지 않습니다.", "invalid_request");
  }

  const result = await changeTemporaryPassword({
    teacherId,
    sessionId,
    newPassword: body.newPassword,
    deviceCookie: parseCookieHeader(req.headers.get("cookie")).get(TEACHER_DEVICE_COOKIE)?.value,
    trustDevice: body.trustDevice === true,
    at: now(),
  });

  switch (result.kind) {
    case "expired":
      return errorResponse(401, "invalid_credentials", "임시 비밀번호가 만료되었습니다. 관리자에게 다시 발급을 요청해 주세요.");
    case "not_required":
      throw new HttpError(403, "비밀번호를 바꿀 필요가 없습니다.", "password_change_not_required");
    case "stale":
      throw new HttpError(409, "계정 정보가 바뀌었습니다. 처음부터 다시 로그인해 주세요.", "account_changed");
    case "policy":
      throw new HttpError(400, result.message, "invalid_password");
    case "ok": {
      const res = Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
      const deviceHeader = deviceCookieHeader(result.deviceAction);
      if (deviceHeader) res.headers.append("Set-Cookie", deviceHeader);
      return res;
    }
  }
});
