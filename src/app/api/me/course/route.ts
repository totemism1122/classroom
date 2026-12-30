import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { switchCourse } from "@/modules/auth/course-switch";
import { requireStudent } from "@/modules/auth/guards";
import { sessionCookie } from "@/modules/auth/session";
import { jsonNoStore } from "@/modules/courses/http";
import { assertExpectedStudent } from "@/modules/sheets/entries-http";

// 과목 바꾸기(ADR 0038 3절): 묶인 과목으로만. 본문 {courseId}. 새 세션 쿠키를 준다. remember는 건드리지 않는다.
export const POST = apiRoute(async (req: Request) => {
  const student = await requireStudent();
  const body = await readAuthJson(req);
  assertExpectedStudent(req, student.studentId);
  const { courseId, session } = await switchCourse(student, body.courseId, now());
  const res = jsonNoStore({ courseId });
  res.headers.append("Set-Cookie", sessionCookie(session.token, session.maxAgeSeconds));
  return res;
});
