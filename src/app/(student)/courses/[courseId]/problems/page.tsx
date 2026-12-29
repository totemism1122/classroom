import type { Metadata } from "next";
import { StudentProblems } from "@/components/problems/student-problems";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { getStudentContext } from "../student-context";

export const metadata: Metadata = { title: "연습문제" };

// 학생 연습문제 화면(이슈 #54). 첫 await는 화면 가드다(ADR 0015, 정적 시험은 하위 폴더에서 "./student-context" 가져오기를 알아보지 못해 가드를 직접 부른다).
// 클라이언트에는 워터마크에 쓸 내 번호·이름만 넘기고, 문항은 화면이 API(requireStudent 가드)로 받아 온다.
export default async function ProblemsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  await requireStudentPage(courseId);
  const me = await getStudentContext(courseId);
  return <StudentProblems courseId={courseId} studentId={me.studentId} student={{ number: me.number, name: me.name }} />;
}
