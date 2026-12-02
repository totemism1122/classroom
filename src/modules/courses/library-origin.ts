import type { Prisma } from "@/generated/prisma/client";
import { courseLabel } from "@/lib/format";

// 공유 라이브러리 항목의 공통 모양(ADR 0014, 0018 이력 #55): 제목·종류·소유 교사·강좌 표시·수정 시각뿐이다. 열람 기록·응답 수 같은 학생 관련 값은 싣지 않는다.
// 소유 교사는 항목이 속한 강좌의 교사다(작성 교사를 따로 두지 않는다). 소단원은 수정 시각 열이 없어 updatedAt이 null이다.

export const LIBRARY_COURSE_SELECT = {
  subject: true,
  grade: true,
  classNo: true,
  schoolYear: { select: { year: true } },
  teacher: { select: { email: true } },
} satisfies Prisma.CourseSelect;

export type LibraryKind = "material" | "unit" | "template";
export type LibraryItem = { kind: LibraryKind; id: string; title: string; ownerEmail: string; courseLabel: string; updatedAt: string | null };

export function toLibraryItem(
  kind: LibraryKind,
  row: { id: string; title: string; updatedAt?: Date; course: Prisma.CourseGetPayload<{ select: typeof LIBRARY_COURSE_SELECT }> },
): LibraryItem {
  return {
    kind,
    id: row.id,
    title: row.title,
    ownerEmail: row.course.teacher.email,
    courseLabel: `${row.course.schoolYear.year}학년도 ${courseLabel(row.course)}`,
    updatedAt: row.updatedAt?.toISOString() ?? null,
  };
}
