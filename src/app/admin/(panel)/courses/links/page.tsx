import type { Metadata } from "next";
import { StudentLinksPanel } from "@/components/admin/student-links-panel";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { listCourses } from "@/modules/courses/courses";
import { linkOverview } from "@/modules/courses/links";

export const metadata: Metadata = { title: "두 과목 학생 묶기" };

// 내 강좌의 학생만 읽는다: listCourses·linkOverview 모두 teacherId 조건으로 조회한다(절대 규칙 2).
export default async function StudentLinksPage() {
  const { teacherId } = await requireTeacherPage();
  const courses = await listCourses(teacherId);
  const years = [...new Map(courses.map((c) => [c.schoolYear.id, c.schoolYear])).values()].sort((a, b) => b.year - a.year);
  const initial = years[0] ? await linkOverview(teacherId, years[0].id) : null;
  return <StudentLinksPanel years={years} initial={initial} />;
}
