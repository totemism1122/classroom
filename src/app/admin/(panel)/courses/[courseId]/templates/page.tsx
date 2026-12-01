import type { Metadata } from "next";
import { TemplatesPanel } from "@/components/admin/templates-panel";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { listTemplates } from "@/modules/sheets/templates";

export const metadata: Metadata = { title: "템플릿" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면. 보관함까지 함께 읽고 화면이 나눠 보인다.
export default async function TemplatesPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, templates] = await Promise.all([getCourse(teacherId, courseId), listTemplates(teacherId, courseId, "include")]);
  return (
    <TemplatesPanel
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      initialTemplates={templates}
    />
  );
}
