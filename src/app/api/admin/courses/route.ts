import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { createCourse, listCourses } from "@/modules/courses/courses";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId, intField, onlyKeys, textField } from "@/modules/courses/input";

// 내 강좌 목록(teacher_id = 본인). 다른 교사의 강좌는 나오지 않는다(ADR 0014).
export const GET = apiRoute(async () => {
  const { teacherId } = await requireTeacher();
  return jsonNoStore({ courses: await listCourses(teacherId) });
});

// 강좌 생성: teacher_id는 항상 본인이다(본문으로 받지 않는다).
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireTeacher();
  const body = await readAuthJson(req);
  onlyKeys(body, ["schoolYearId", "subject", "grade", "classNo"]);
  const course = await createCourse(teacherId, {
    schoolYearId: bodyId(body.schoolYearId, "학년도"),
    subject: textField(body, "subject", "과목", 30),
    grade: intField(body, "grade", "학년", 1, 6),
    classNo: intField(body, "classNo", "반", 1, 99),
  });
  return jsonNoStore({ course }, 201);
});
