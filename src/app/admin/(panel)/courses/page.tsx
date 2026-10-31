import type { Metadata } from "next";
import { CoursesPanel } from "@/components/admin/courses-panel";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { listCourses } from "@/modules/courses/courses";
import { listSchoolYears } from "@/modules/courses/school-years";

export const metadata: Metadata = { title: "강좌" };

// 내 강좌만 읽는다: listCourses(teacherId)는 teacherId 조건으로 조회한다(절대 규칙 2). 학년도는 모든 교사가 읽는 공용 목록이다.
export default async function CoursesPage() {
  const { teacherId, role } = await requireTeacherPage();
  const [courses, years] = await Promise.all([listCourses(teacherId), listSchoolYears()]);
  return <CoursesPanel initialCourses={courses} initialYears={years} isOwner={role === "owner"} />;
}
