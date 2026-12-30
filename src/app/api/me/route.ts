import { db } from "@/lib/db";
import { HttpError, apiRoute } from "@/lib/errors";
import { listLinkedCourses } from "@/modules/auth/course-switch";
import { requireStudent } from "@/modules/auth/guards";

// 가드 반환값으로 소유자 조건을 거는 기본 패턴(절대 규칙 2). 본인의 번호·이름·강좌와 묶인 과목의 강좌 id·이름만 돌려준다.
export const GET = apiRoute(async () => {
  const session = await requireStudent();
  const student = await db.student.findUnique({
    where: { id: session.studentId },
    select: {
      number: true,
      name: true,
      course: { select: { id: true, subject: true, grade: true, classNo: true } },
    },
  });
  if (!student) throw new HttpError(404, "학생을 찾을 수 없습니다.");
  // linked: 바꿀 수 있는 다른 과목(ADR 0038). 묶이지 않았으면 빈 목록.
  return Response.json({ student, linked: await listLinkedCourses(session.studentId) }, { headers: { "Cache-Control": "no-store" } });
});
