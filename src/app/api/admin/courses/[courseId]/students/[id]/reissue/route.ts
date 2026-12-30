import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { linkedOthers, reissueCode } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 재발급 화면이 먼저 읽는다: 이 학생과 묶인 다른 과목(ADR 0038 4절).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, id } = await params;
  return jsonNoStore({ linked: await linkedOthers(teacherId, courseId, pathId(id, "학생")) });
});

// 코드 재발급: 새 코드는 이 응답에만 실린다. 구 코드·세션·remember는 같은 트랜잭션에서 모두 무효가 된다. `?linked=1`이면 묶인 과목의 코드도 함께 만든다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, id } = await params;
  return jsonNoStore(await reissueCode(teacherId, courseId, pathId(id, "학생"), now(), new URL(req.url).searchParams.get("linked") === "1"));
});
