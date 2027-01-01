import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { EntryReview } from "@/components/admin/entry-review";
import { RefreshStaleRead } from "@/components/admin/refresh-stale-read";
import { HttpError } from "@/lib/errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { ownedPathId } from "@/modules/sheets/entries";
import { getTeacherEntry, listTemplateEntries } from "@/modules/sheets/teacher-entries";

type Params = { params: Promise<{ courseId: string; templateId: string; entryId: string }> };

/** 제목과 화면이 같은 조회를 한 번만 한다. */
const loadEntry = cache((teacherId: string, courseId: string, entryId: string) => getTeacherEntry(teacherId, courseId, ownedPathId(entryId)));

// 문서 제목은 학생을 옮길 때 낭독된다. 번호와 템플릿 이름만 넣는다(이름은 넣지 않는다). 가드와 조회는 화면과 같다.
export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { courseId, templateId, entryId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  try {
    const { template, entry } = await loadEntry(teacherId, courseId, entryId);
    if (template.id === templateId) return { title: `${entry.student.number}번 ${template.title} 채점` };
  } catch (error) {
    if (!(error instanceof HttpError && (error.status === 403 || error.status === 404))) throw error;
  }
  return { title: "학생 기록 보기" };
}

// 첫 줄 가드: 내 강좌가 아니면 403 화면. 내 강좌 안에서 없거나 남의 엔트리·다른 템플릿의 엔트리는 같은 404 화면이다(존재 여부를 알리지 않는다).
export default async function EntryReviewPage({ params }: Params) {
  const { courseId, templateId, entryId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  let detail;
  try {
    detail = await loadEntry(teacherId, courseId, entryId);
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
