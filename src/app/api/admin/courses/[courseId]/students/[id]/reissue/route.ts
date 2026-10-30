import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { reissueCode } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 코드 재발급: 새 코드는 이 응답에만 실린다. 구 코드·세션·remember는 같은 트랜잭션에서 모두 무효가 된다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, id } = await params;
  return jsonNoStore(await reissueCode(teacherId, courseId, pathId(id, "학생"), now()));
});
