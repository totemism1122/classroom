import type { Metadata } from "next";
import { AiSettingsPanel } from "@/components/admin/ai-settings-panel";
import { getCourseAiSettings } from "@/modules/ai/admin";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";

export const metadata: Metadata = { title: "AI 설정" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함, owner도 남의 강좌는) 403 화면.
export default async function AiSettingsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, settings] = await Promise.all([getCourse(teacherId, courseId), getCourseAiSettings(teacherId, courseId)]);
  return (
    <AiSettingsPanel
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      initial={settings}
    />
  );
}
