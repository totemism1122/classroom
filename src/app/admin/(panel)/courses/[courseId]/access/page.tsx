import type { Metadata } from "next";
import { AccessPanel } from "@/components/admin/access-panel";
import { now } from "@/lib/time";
import { teacherAccess } from "@/modules/access/settings";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";

export const metadata: Metadata = { title: "시간표" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면. 시간표·날짜 예외·수동 열기는 teacherAccess가 소유 검사 뒤에 읽는다(ADR 0024 6절).
export default async function AccessPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, access] = await Promise.all([getCourse(teacherId, courseId), teacherAccess(teacherId, courseId, now())]);
  return <AccessPanel course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }} initial={access} />;
}
