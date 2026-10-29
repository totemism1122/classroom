import { HttpError, apiRoute } from "@/lib/errors";
import { requireMfaPending } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { startTeacherSetup } from "@/modules/auth/teacher-setup";

// 첫 로그인 설정 1단계: TOTP 비밀을 새로 만들어 otpauth URI로 돌려준다(응답에만 평문이 있고 DB에는 암호문만 저장한다).
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireMfaPending();
  assertSameSiteRequest(req);
  const result = await startTeacherSetup(teacherId);
  if (result.kind === "not_required") throw new HttpError(403, "첫 로그인 설정이 필요하지 않습니다.", "setup_not_required");
  return Response.json({ otpauthUri: result.otpauthUri }, { headers: { "Cache-Control": "no-store" } });
});
