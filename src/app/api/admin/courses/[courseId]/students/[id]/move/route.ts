import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId, onlyKeys, optionalIntField, pathId } from "@/modules/courses/input";
import { MAX_STUDENT_NUMBER, MIN_STUDENT_NUMBER } from "@/modules/courses/roster-parse";
import { moveStudent } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 다른 내 강좌로 이동. 본문 {targetCourseId, number?}. 대상 강좌가 내 강좌가 아니면 403, 옮길 번호가 이미 있으면 409. 이동하면 그 학생의 세션·remember가 폐기된다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["targetCourseId", "number"]);
  const targetCourseId = bodyId(body.targetCourseId, "대상 강좌");
  const number = optionalIntField(body, "number", "번호", MIN_STUDENT_NUMBER, MAX_STUDENT_NUMBER);
  const { courseId, id } = await params;
  return jsonNoStore({ student: await moveStudent(teacherId, courseId, pathId(id, "학생"), targetCourseId, now(), number) });
});
