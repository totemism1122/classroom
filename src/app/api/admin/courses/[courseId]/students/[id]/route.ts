import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { intField, invalid, onlyKeys, pathId } from "@/modules/courses/input";
import { checkName, MAX_STUDENT_NUMBER, MIN_STUDENT_NUMBER } from "@/modules/courses/roster-parse";
import { deleteStudent, updateStudent, type StudentPatch } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 이름·번호·상태 변경. 코드는 바뀌지 않는다(바꾸려면 reissue). status를 inactive로 바꾸면 세션·remember가 폐기된다.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["name", "number", "status"]);
  const patch: StudentPatch = {};
  if (body.name !== undefined) {
    if (body.name === null) patch.name = null;
    else {
      const checked = typeof body.name === "string" ? checkName(body.name) : { error: "이름은 글자여야 합니다." };
      if ("error" in checked) throw invalid(checked.error);
      patch.name = checked.name;
    }
  }
  if (body.number !== undefined) patch.number = intField(body, "number", "번호", MIN_STUDENT_NUMBER, MAX_STUDENT_NUMBER);
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "inactive") throw invalid("status는 active 또는 inactive여야 합니다.");
    patch.status = body.status;
  }
  if (Object.keys(patch).length === 0) throw invalid("바꿀 항목이 없습니다.");
  const { courseId, id } = await params;
  return jsonNoStore({ student: await updateStudent(teacherId, courseId, pathId(id, "학생"), patch, now()) });
});

export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, id } = await params;
  await deleteStudent(teacherId, courseId, pathId(id, "학생"));
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
