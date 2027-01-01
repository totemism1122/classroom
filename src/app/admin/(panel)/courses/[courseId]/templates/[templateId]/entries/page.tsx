import type { Metadata } from "next";
import { EntriesPanel } from "@/components/admin/entries-panel";
import { RefreshStaleRead } from "@/components/admin/refresh-stale-read";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { countTemplatePhotos } from "@/modules/sheets/export-data";
import { listTemplateEntries } from "@/modules/sheets/teacher-entries";

export const metadata: Metadata = { title: "학생 기록" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면, 내 강좌에 없는 템플릿 id는 404 화면. 현재 명단과 엔트리 기준의 이동·비활성 학생 기록을 함께 읽는다.
export default async function TemplateEntriesPage({ params }: { params: Promise<{ courseId: string; templateId: string }> }) {
  const { courseId, templateId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, list, photoCount] = await Promise.all([
    getCourse(teacherId, courseId),
    orNotFound(async () => listTemplateEntries(teacherId, courseId, pathId(templateId, "템플릿"))),
    orNotFound(async () => countTemplatePhotos(teacherId, courseId, pathId(templateId, "템플릿"))),
  ]);
  return (
    <>
      <RefreshStaleRead courseId={courseId} readId={crypto.randomUUID()} />
      <EntriesPanel
        course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
        template={list.template}
        entries={list.entries}
        photoCount={photoCount}
      />
    </>
  );
}
