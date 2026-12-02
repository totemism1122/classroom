import type { Metadata } from "next";
import { LibraryTemplateView } from "@/components/admin/library-detail";
import { courseLabel } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { listCourses } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { getLibraryTemplate } from "@/modules/sheets/library";

export const metadata: Metadata = { title: "라이브러리 템플릿" };

// 공유 라이브러리의 시트 템플릿 미리보기(이슈 113). 읽기는 교사라면 누구나, 복사해 넣을 강좌는 내 강좌만 고른다(listCourses(teacherId)).
export default async function LibraryTemplatePage({ params }: { params: Promise<{ id: string }> }) {
  const { teacherId } = await requireTeacherPage();
  const { id } = await params;
  const [template, courses] = await Promise.all([orNotFound(() => getLibraryTemplate(pathId(id, "템플릿"))), listCourses(teacherId)]);
  const targets = courses.map((course) => ({ id: course.id, label: `${course.schoolYear.year}학년도 ${courseLabel(course)}`, readOnly: course.schoolYear.readOnly }));
  return <LibraryTemplateView template={template} courses={targets} />;
}
