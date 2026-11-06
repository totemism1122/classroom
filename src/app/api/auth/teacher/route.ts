import { HttpError, apiRoute, errorResponse } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { clientIp, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { TEACHER_DEVICE_COOKIE, deviceCookieHeader } from "@/modules/auth/teacher-device";
import { sessionCookie } from "@/modules/auth/session";
import { loginTeacher, normalizeEmail } from "@/modules/auth/teacher-login";

const MAX_EMAIL_LENGTH = 254;

// 세션이 생기기 전 단계라 가드 대신 rate limit을 건다(ADR 0010, 0012). 순서는 학생 로그인과 같다: CSRF 403 → 415 → 413 → 400.
export const POST = apiRoute(async (req: Request) => {
  const body = await readAuthJson(req);
  if (typeof body.email !== "string" || typeof body.password !== "string") {
    throw new HttpError(400, "이메일과 비밀번호를 입력해 주세요.", "invalid_request");
  }
  const email = normalizeEmail(body.email);
  if (email === "" || email.length > MAX_EMAIL_LENGTH || body.password === "") {
    throw new HttpError(400, "이메일과 비밀번호를 입력해 주세요.", "invalid_request");
  }
  if (body.trustDevice !== undefined && typeof body.trustDevice !== "boolean") {
    throw new HttpError(400, "요청 형식이 올바르지 않습니다.", "invalid_request");
  }

  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const result = await loginTeacher({
    email,
    password: body.password,
    ip: clientIp(req.headers.get("x-forwarded-for")),
    deviceCookie: cookies.get(TEACHER_DEVICE_COOKIE)?.value,
    trustDevice: body.trustDevice === true,
    previousSessionToken: sessionTokenFrom(cookies),
    deviceSummary: summarizeUserAgent(req.headers.get("user-agent")),
    at: now(),
  });

  if (result.kind === "locked") {
    return errorResponse(429, "too_many_attempts", "시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.", {
      "Retry-After": String(result.retryAfterSeconds),
    });
  }
  if (result.kind === "invalid") return errorResponse(401, "invalid_credentials", "이메일 또는 비밀번호를 확인해 주세요.");

  // 비밀번호가 맞으면 정식 세션(8시간)이다. next가 password인 교사(임시 비밀번호)는 교체 전에는 requireTeacher가 403이다(ADR 0021).
  const res = Response.json({ next: result.next }, { headers: { "Cache-Control": "no-store" } });
  res.headers.append("Set-Cookie", sessionCookie(result.session.token, result.session.maxAgeSeconds));
  // "이 기기 기억"을 켰으면 신뢰 표시(발급 상한을 넘었으면 없음), 껐으면 같은 교사의 낡은 표시 삭제 (ADR 0017)
  const deviceHeader = deviceCookieHeader(result.deviceAction);
  if (deviceHeader) res.headers.append("Set-Cookie", deviceHeader);
  return res;
});
