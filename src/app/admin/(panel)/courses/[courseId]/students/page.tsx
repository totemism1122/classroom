import type { Metadata } from "next";
import { StudentsPanel } from "@/components/admin/students-panel";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse, listCourses } from "@/modules/courses/courses";
import { listStudents } from "@/modules/courses/students";
import { courseLabel } from "@/lib/format";

export const metadata: Metadata = { title: "명단" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면. 명단은 코드 없이(발급 일시만) 읽는다(ADR 0008).
export default async function StudentsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, students, mine] = await Promise.all([getCourse(teacherId, courseId), listStudents(teacherId, courseId), listCourses(teacherId)]);
  // 옮길 수 있는 강좌: 내 다른 강좌 중 읽기 전용 학년도가 아닌 것
  const targets = mine.filter((c) => c.id !== courseId && !c.schoolYear.readOnly).map((c) => ({ id: c.id, label: `${c.schoolYear.year}학년도 ${courseLabel(c)}` }));
  return (
    <StudentsPanel
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      initialStudents={students}
      targets={targets}
    />
  );
}
