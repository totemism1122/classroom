import { HttpError, apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { parseCookieHeader } from "@/modules/auth/request-session";
import { sessionCookie } from "@/modules/auth/session";
import { TEACHER_DEVICE_COOKIE, claimedTeacherId, clearedTeacherDeviceCookie } from "@/modules/auth/teacher-device";
import { changeOwnPassword } from "@/modules/auth/teacher-password";

// 교사 본인의 비밀번호 바꾸기(ADR 0033). 대상은 세션의 교사뿐이다. 성공하면 모든 세션·신뢰 기기를 끊고 새 세션 쿠키를 준다.
export const POST = apiRoute(async (req: Request) => {
  const { teacherId, sessionId } = await requireTeacher();
  const body = await readAuthJson(req);
  const { currentPassword, newPassword } = body;
  if (typeof currentPassword !== "string" || currentPassword === "" || typeof newPassword !== "string") {
    throw new HttpError(400, "지금 비밀번호와 새 비밀번호를 입력해 주세요.", "invalid_request");
  }

  const result = await changeOwnPassword({ teacherId, sessionId, currentPassword, newPassword, at: now() });
  switch (result.kind) {
    case "locked":
      throw new HttpError(429, "시도 횟수가 많습니다. 잠시 뒤에 다시 시도해 주세요.", "too_many_attempts", { "Retry-After": String(result.retryAfterSeconds) });
    case "wrong_password":
      throw new HttpError(400, "지금 비밀번호가 맞지 않습니다.", "wrong_password");
    case "policy":
      throw new HttpError(400, result.message, "invalid_password");
    case "stale":
      throw new HttpError(409, "계정 정보가 바뀌었습니다. 다시 로그인해 주세요.", "account_changed");
    case "ok": {
      const res = Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
      // 비밀번호가 바뀌어 표시는 이미 무효다. 이 브라우저의 것이면 지운다(다른 교사의 표시는 건드리지 않는다).
      if (claimedTeacherId(parseCookieHeader(req.headers.get("cookie")).get(TEACHER_DEVICE_COOKIE)?.value) === teacherId) {
        res.headers.append("Set-Cookie", clearedTeacherDeviceCookie());
      }
      return res;
    }
  }
});
