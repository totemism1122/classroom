import type { Metadata } from "next";
import { LibraryMaterialView } from "@/components/admin/library-detail";
import { courseLabel } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { pathId } from "@/modules/courses/input";
import { listCourses } from "@/modules/courses/courses";
import { getLibraryMaterial } from "@/modules/materials/library";

export const metadata: Metadata = { title: "라이브러리 자료" };

// 공유 라이브러리의 자료 미리보기. 읽기는 교사라면 누구나, 복사해 넣을 강좌는 내 강좌만 고른다(listCourses(teacherId)).
export default async function LibraryMaterialPage({ params }: { params: Promise<{ id: string }> }) {
  const { teacherId } = await requireTeacherPage();
  const { id } = await params;
  const [material, courses] = await Promise.all([orNotFound(() => getLibraryMaterial(pathId(id, "자료"))), listCourses(teacherId)]);
  const targets = courses.map((course) => ({ id: course.id, label: `${course.schoolYear.year}학년도 ${courseLabel(course)}`, readOnly: course.schoolYear.readOnly }));
  return <LibraryMaterialView material={material} courses={targets} />;
}
