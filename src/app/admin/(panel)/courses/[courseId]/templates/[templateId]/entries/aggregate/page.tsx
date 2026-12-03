import type { Metadata } from "next";
import { AggregatePanel } from "@/components/admin/aggregate-panel";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { loadAggregate } from "@/modules/sheets/aggregate";

export const metadata: Metadata = { title: "집계 보기" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면, 내 강좌에 없는 템플릿 id는 404 화면. 읽기 경로는 내보내기와 같은 소유자 조건 조회다.
export default async function TemplateAggregatePage({ params }: { params: Promise<{ courseId: string; templateId: string }> }) {
  const { courseId, templateId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const id = pathId(templateId, "템플릿");
  const [course, aggregate] = await Promise.all([getCourse(teacherId, courseId), orNotFound(() => loadAggregate(teacherId, courseId, id))]);
  return (
    <AggregatePanel
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      templateId={id}
      aggregate={aggregate}
    />
  );
}
