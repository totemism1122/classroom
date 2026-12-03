import type { Metadata } from "next";
import { AiThreadsPanel } from "@/components/admin/ai-threads-panel";
import { DEFAULT_THREAD_LIMIT, listCourseThreads } from "@/modules/ai/admin";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";

export const metadata: Metadata = { title: "AI 질문 기록" };

// 첫 줄 가드: 내 강좌가 아니면(owner도 남의 강좌는) 403 화면. 기록 조회는 `course: { teacherId }` 조건을 거친다(절대 규칙 2).
export default async function AiThreadsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, page] = await Promise.all([getCourse(teacherId, courseId), listCourseThreads(teacherId, courseId, { cursor: null, limit: DEFAULT_THREAD_LIMIT })]);
  return <AiThreadsPanel course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year }} initial={page} />;
}
