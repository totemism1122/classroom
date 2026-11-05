import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProblemImport } from "@/components/admin/problem-import";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { courseLabel } from "@/lib/format";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { findOwnUnit } from "@/modules/problems/units";

export const metadata: Metadata = { title: "문항 일괄 등록" };

/** 내 강좌의 소단원. 형식이 틀렸거나 없거나 남의 강좌 소속이면 404 화면(존재 여부를 알리지 않는다). */
async function ownUnitOrNotFound(teacherId: string, courseId: string, unitId: string) {
  try {
    return await findOwnUnit(db, teacherId, courseId, pathId(unitId, "소단원"));
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) notFound();
    throw error;
  }
}

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면.
export default async function ProblemImportPage({ params }: { params: Promise<{ courseId: string; unitId: string }> }) {
  const { courseId, unitId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, unit] = await Promise.all([getCourse(teacherId, courseId), ownUnitOrNotFound(teacherId, courseId, unitId)]);
  return (
    <ProblemImport
      course={{ id: course.id, label: courseLabel(course), year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      unit={{ id: unit.id, chapter: unit.chapter, section: unit.section, title: unit.title }}
    />
  );
}
