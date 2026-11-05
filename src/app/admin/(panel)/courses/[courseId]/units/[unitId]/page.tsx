import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { UnitPanel } from "@/components/admin/unit-panel";
import { courseLabel } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { listProblemSummaries } from "@/modules/problems/problems";
import { listUnits } from "@/modules/problems/units";

export const metadata: Metadata = { title: "소단원" };

// 첫 줄 가드: 내 강좌가 아니면 403 화면. 소단원·문항은 내 강좌 조건으로 읽고, 내 강좌에 없는 소단원 id는 404 화면이다.
export default async function UnitPage({ params }: { params: Promise<{ courseId: string; unitId: string }> }) {
  const { courseId, unitId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, units, problems] = await Promise.all([getCourse(teacherId, courseId), listUnits(teacherId, courseId), orNotFound(() => listProblemSummaries(teacherId, courseId, pathId(unitId, "소단원")))]);
  const unit = units.find((u) => u.id === unitId);
  if (!unit) notFound();
  return <UnitPanel course={{ id: course.id, label: courseLabel(course), readOnly: course.schoolYear.readOnly }} unit={unit} initialProblems={problems} />;
}
