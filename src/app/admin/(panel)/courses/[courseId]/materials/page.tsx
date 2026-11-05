import type { Metadata } from "next";
import { MaterialsPanel } from "@/components/admin/materials-panel";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { listMaterials } from "@/modules/materials/service";

export const metadata: Metadata = { title: "자료" };

// 첫 줄 가드: 내 강좌가 아니면(없는 강좌 포함) 403 화면. 자료 목록은 본문 없이 요약만 읽는다(수정을 열 때 한 건을 따로 읽는다).
export default async function MaterialsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, materials] = await Promise.all([getCourse(teacherId, courseId), listMaterials(teacherId, courseId)]);
  return (
    <MaterialsPanel
      course={{ id: course.id, subject: course.subject, grade: course.grade, classNo: course.classNo, year: course.schoolYear.year, readOnly: course.schoolYear.readOnly }}
      initialMaterials={materials}
    />
  );
}
