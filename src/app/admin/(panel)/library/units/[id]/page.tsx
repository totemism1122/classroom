import type { Metadata } from "next";
import { LibraryUnitView } from "@/components/admin/library-detail";
import { courseLabel } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { pathId } from "@/modules/courses/input";
import { listCourses } from "@/modules/courses/courses";
import { getLibraryUnit } from "@/modules/problems/library";

export const metadata: Metadata = { title: "라이브러리 소단원" };

// 공유 라이브러리의 소단원 미리보기(문항 포함). 읽기는 교사라면 누구나, 복사해 넣을 강좌는 내 강좌만 고른다(listCourses(teacherId)).
export default async function LibraryUnitPage({ params }: { params: Promise<{ id: string }> }) {
  const { teacherId } = await requireTeacherPage();
  const { id } = await params;
  const [unit, courses] = await Promise.all([orNotFound(() => getLibraryUnit(pathId(id, "소단원"))), listCourses(teacherId)]);
  const targets = courses.map((course) => ({ id: course.id, label: `${course.schoolYear.year}학년도 ${courseLabel(course)}`, readOnly: course.schoolYear.readOnly }));
  return <LibraryUnitView unit={unit} courses={targets} />;
}
