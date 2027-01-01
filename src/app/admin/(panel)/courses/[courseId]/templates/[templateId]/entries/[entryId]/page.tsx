import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EntryReview } from "@/components/admin/entry-review";
import { RefreshStaleRead } from "@/components/admin/refresh-stale-read";
import { HttpError } from "@/lib/errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { ownedPathId } from "@/modules/sheets/entries";
import { getTeacherEntry, listTemplateEntries } from "@/modules/sheets/teacher-entries";

export const metadata: Metadata = { title: "학생 기록 보기" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면. 내 강좌 안에서 없거나 남의 엔트리·다른 템플릿의 엔트리는 같은 404 화면이다(존재 여부를 알리지 않는다).
export default async function EntryReviewPage({ params }: { params: Promise<{ courseId: string; templateId: string; entryId: string }> }) {
  const { courseId, templateId, entryId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  let detail;
  try {
    detail = await getTeacherEntry(teacherId, courseId, ownedPathId(entryId));
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) notFound();
    throw error;
  }
  if (detail.template.id !== templateId) notFound();
  const [course, list] = await Promise.all([getCourse(teacherId, courseId), listTemplateEntries(teacherId, courseId, templateId)]);
  const withEntry = list.entries.filter((e) => e.entryId !== null);
  const index = withEntry.findIndex((e) => e.entryId === entryId);
  const href = (id: string | null | undefined) => (id ? `/admin/courses/${courseId}/templates/${templateId}/entries/${id}` : null);
  return (
    <>
      <RefreshStaleRead key={detail.entry.id} courseId={courseId} readId={crypto.randomUUID()} />
      <EntryReview
        key={detail.entry.id}
        course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
        template={detail.template}
        initial={detail.entry}
        prevHref={href(withEntry[index - 1]?.entryId)}
        nextHref={href(withEntry[index + 1]?.entryId)}
        position={{ index: index + 1, total: withEntry.length }}
        entries={list.entries}
      />
    </>
  );
}
