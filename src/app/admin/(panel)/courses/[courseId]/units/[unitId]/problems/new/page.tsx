import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProblemEditor } from "@/components/admin/problem-editor";
import { parseDifficultyParam } from "@/lib/difficulty";
import { courseLabel } from "@/lib/format";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { listUnits } from "@/modules/problems/units";

export const metadata: Metadata = { title: "문항 추가" };

type Props = { params: Promise<{ courseId: string; unitId: string }>; searchParams: Promise<{ difficulty?: string }> };

// 첫 줄 가드: 내 강좌가 아니면 403 화면. 소단원은 내 강좌 조건으로 읽고, 없거나 형식이 틀린 id는 404 화면이다.
export default async function NewProblemPage({ params, searchParams }: Props) {
  const { courseId, unitId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const { difficulty } = await searchParams;
  const [course, units] = await Promise.all([getCourse(teacherId, courseId), listUnits(teacherId, courseId)]);
  const unit = units.find((u) => u.id === unitId);
  if (!unit) notFound();
  return (
    <ProblemEditor
      course={{ id: course.id, label: courseLabel(course), readOnly: course.schoolYear.readOnly }}
      unit={{ id: unit.id, label: `${unit.section} ${unit.title}` }}
      problem={null}
      initialDifficulty={parseDifficultyParam(difficulty)}
    />
  );
}
