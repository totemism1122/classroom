import type { Metadata } from "next";
import { TemplateEditor } from "@/components/admin/template-editor";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { getTemplate, presetSummaries } from "@/modules/sheets/templates";

export const metadata: Metadata = { title: "템플릿 편집" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면, 내 강좌에 없는 템플릿 id는 404 화면.
export default async function TemplateEditorPage({ params }: { params: Promise<{ courseId: string; templateId: string }> }) {
  const { courseId, templateId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, template] = await Promise.all([getCourse(teacherId, courseId), orNotFound(() => getTemplate(teacherId, courseId, pathId(templateId, "템플릿")))]);
  const summaries = await presetSummaries(courseId, template.schema);
  return (
    <TemplateEditor
      key={template.id}
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      initial={template}
      presetSummaries={summaries}
    />
  );
}
