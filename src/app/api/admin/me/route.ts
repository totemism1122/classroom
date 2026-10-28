import { db } from "@/lib/db";
import { HttpError, apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";

// 교사 본인 정보와 담당 강좌만 돌려준다. 조회 조건은 가드가 돌려준 teacherId.
export const GET = apiRoute(async () => {
  const session = await requireTeacher();
  const [teacher, courses] = await Promise.all([
    db.teacher.findUnique({ where: { id: session.teacherId }, select: { email: true, role: true } }),
    db.course.findMany({
      where: { teacherId: session.teacherId },
      select: { id: true, schoolYear: { select: { year: true } }, subject: true, grade: true, classNo: true },
      orderBy: [{ schoolYear: { year: "desc" } }, { grade: "asc" }, { classNo: "asc" }],
    }),
  ]);
  if (!teacher) throw new HttpError(404, "교사를 찾을 수 없습니다.");
  return Response.json(
    {
      teacher,
      courses: courses.map(({ schoolYear, ...rest }) => ({ ...rest, year: schoolYear.year })),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
});
