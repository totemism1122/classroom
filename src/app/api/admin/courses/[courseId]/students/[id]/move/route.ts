import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId, onlyKeys, pathId } from "@/modules/courses/input";
import { moveStudent } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 다른 내 강좌로 이동. 대상 강좌가 내 강좌가 아니면 403, 같은 번호가 이미 있으면 409. 이동하면 그 학생의 세션·remember가 폐기된다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["targetCourseId"]);
  const targetCourseId = bodyId(body.targetCourseId, "대상 강좌");
  const { courseId, id } = await params;
  return jsonNoStore({ student: await moveStudent(teacherId, courseId, pathId(id, "학생"), targetCourseId, now()) });
});
