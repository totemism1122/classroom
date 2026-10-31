import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { releaseIpLock } from "@/modules/auth/login-lock";
import { assertSameSiteRequest, clientIp } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 이 요청을 보낸 교사의 접속 IP에 걸린 학생 로그인 IP 잠금을 푼다(ADR 0016). 본문 없음: 풀 대상을 교사가 지정할 수 없다.
// 그 IP를 쓰는 모든 강좌의 학생에게 적용된다(잠금이 처음부터 IP 단위). 기기 잠금은 풀지 않는다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId } = await params;
  return jsonNoStore(await releaseIpLock(teacherId, courseId, clientIp(req.headers.get("x-forwarded-for")), now()));
});
