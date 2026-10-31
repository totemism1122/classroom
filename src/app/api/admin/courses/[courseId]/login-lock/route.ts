import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { getIpLock } from "@/modules/auth/login-lock";
import { clientIp } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 이 요청을 보낸 교사의 접속 IP에 학생 로그인 IP 잠금이 걸려 있는지(ADR 0016). 다른 IP는 물을 수 없다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireTeacher((await params).courseId);
  return jsonNoStore({ ip: await getIpLock(clientIp(req.headers.get("x-forwarded-for")), now()) });
});
