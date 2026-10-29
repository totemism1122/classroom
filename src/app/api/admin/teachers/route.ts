import { HttpError, apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireOwner } from "@/modules/auth/guards";
import { readJsonObject } from "@/modules/auth/json-body";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { inviteTeacher, listTeachers } from "@/modules/auth/teacher-accounts";
import { normalizeEmail } from "@/modules/auth/teacher-login";

const MAX_EMAIL_LENGTH = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 교사 목록 (owner 전용, ADR 0014). 비밀번호 해시·TOTP 비밀은 내보내지 않는다.
export const GET = apiRoute(async () => {
  await requireOwner();
  return Response.json({ teachers: await listTeachers() }, { headers: { "Cache-Control": "no-store" } });
});

// 동료 교사 초대: 임시 비밀번호(16자, 7일)는 이 응답에만 한 번 실린다.
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireOwner();
  assertSameSiteRequest(req);
  const body = await readJsonObject(req);
  if (typeof body?.email !== "string") throw new HttpError(400, "이메일을 입력해 주세요.", "invalid_request");
  const email = normalizeEmail(body.email);
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_SHAPE.test(email)) throw new HttpError(400, "이메일 형식이 올바르지 않습니다.", "invalid_request");

  const issued = await inviteTeacher(teacherId, email, now());
  return Response.json(issued, { status: 201, headers: { "Cache-Control": "no-store" } });
});
