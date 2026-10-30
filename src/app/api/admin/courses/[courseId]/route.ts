import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { deleteCourse, getCourse, updateCourse } from "@/modules/courses/courses";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys, optionalBoolField, optionalIntField, optionalTextField, invalid } from "@/modules/courses/input";

type Context = { params: Promise<{ courseId: string }> };

export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore({ course: await getCourse(teacherId, (await params).courseId) });
});

export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["subject", "grade", "classNo", "rememberEnabled"]);
  const patch = {
    subject: optionalTextField(body, "subject", "과목", 30),
    grade: optionalIntField(body, "grade", "학년", 1, 6),
    classNo: optionalIntField(body, "classNo", "반", 1, 99),
    rememberEnabled: optionalBoolField(body, "rememberEnabled", "자동 로그인"),
  };
  const changes = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if (Object.keys(changes).length === 0) throw invalid("바꿀 항목이 없습니다.");
  return jsonNoStore({ course: await updateCourse(teacherId, (await params).courseId, changes) });
});

// 학생이 있는 강좌는 지우지 않는다.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  await deleteCourse(teacherId, (await params).courseId);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
