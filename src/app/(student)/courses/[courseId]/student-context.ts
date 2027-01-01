import { notFound } from "next/navigation";
import { cache } from "react";
import { db } from "@/lib/db";
import { requireStudentPage } from "@/modules/auth/page-guards";

// 강좌 화면의 레이아웃과 페이지가 함께 쓰는 본인 정보. 레이아웃과 페이지는 독립적으로 렌더되므로 각자 가드를 부르되,
// cache()로 한 요청 안에서는 한 번만 조회한다. 조회 조건은 가드가 돌려준 studentId다(절대 규칙 2).
export const getStudentContext = cache(async (courseId: string) => {
  const { studentId } = await requireStudentPage(courseId);
  const student = await db.student.findUnique({
    where: { id: studentId },
    select: { number: true, name: true, course: { select: { subject: true, grade: true, classNo: true, schoolYear: { select: { readOnly: true } } } } },
  });
  if (!student) notFound(); // 가드를 통과한 직후 사라진 학생(경합)
  return { studentId, readOnly: student.course.schoolYear.readOnly, number: student.number, name: student.name, courseLabel: `${student.course.subject} ${student.course.grade}학년 ${student.course.classNo}반` };
});
