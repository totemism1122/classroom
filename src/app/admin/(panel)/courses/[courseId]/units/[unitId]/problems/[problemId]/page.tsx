import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProblemEditor } from "@/components/admin/problem-editor";
import { courseLabel } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { getProblem } from "@/modules/problems/problems";
import { listUnits } from "@/modules/problems/units";

export const metadata: Metadata = { title: "문항 수정" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면. 문항은 내 강좌의 그 소단원 조건으로 읽고(getProblem), 없거나 남의 것이거나 형식이 틀린 id는 404 화면이다.
export default async function ProblemPage({ params }: { params: Promise<{ courseId: string; unitId: string; problemId: string }> }) {
  const { courseId, unitId, problemId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, units, problem] = await Promise.all([
    getCourse(teacherId, courseId),
    listUnits(teacherId, courseId),
    orNotFound(() => getProblem(teacherId, courseId, pathId(unitId, "소단원"), pathId(problemId, "문항"))),
  ]);
  const unit = units.find((u) => u.id === unitId);
  if (!unit) notFound();
  return (
    <ProblemEditor
      course={{ id: course.id, label: courseLabel(course), readOnly: course.schoolYear.readOnly }}
      unit={{ id: unit.id, label: `${unit.section} ${unit.title}` }}
      problem={problem}
      initialDifficulty={problem.difficulty}
    />
  );
}
