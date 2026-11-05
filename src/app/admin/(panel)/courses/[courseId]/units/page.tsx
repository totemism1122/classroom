import type { Metadata } from "next";
import { UnitsPanel } from "@/components/admin/units-panel";
import { courseLabel } from "@/lib/format";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { listUnits } from "@/modules/problems/units";

export const metadata: Metadata = { title: "소단원·문항" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면. 소단원은 listUnits(teacherId, courseId)가 내 강좌 조건으로 읽는다(ADR 0014).
export default async function UnitsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, units] = await Promise.all([getCourse(teacherId, courseId), listUnits(teacherId, courseId)]);
  return <UnitsPanel course={{ id: course.id, label: courseLabel(course), readOnly: course.schoolYear.readOnly }} initialUnits={units} />;
}
