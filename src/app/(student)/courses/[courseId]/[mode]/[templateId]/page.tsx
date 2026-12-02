import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StudentSheet } from "@/components/sheets/student-sheet";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { listMyEntries } from "@/modules/sheets/entries";
import { getStudentContext } from "../../student-context";
import { SHEET_MODES } from "@/modules/sheets/types";

export const metadata: Metadata = { title: "표 작성" };

// 학생 그리드 화면(이슈 108, ADR 0022). 첫 await는 화면 가드다. 템플릿과 내 엔트리는 학생 id 조건으로만 읽고(listMyEntries),
// 내 강좌의 게시된 템플릿이 아니거나 주소의 mode가 템플릿과 다르면 404다. 저장·제출은 화면이 API(requireStudent 가드)로 한다.
export default async function SheetPage({ params }: { params: Promise<{ courseId: string; mode: string; templateId: string }> }) {
  const { courseId, mode, templateId } = await params;
  const { studentId } = await requireStudentPage(courseId);
  if (!SHEET_MODES.some((m) => m === mode)) notFound();
  const me = await getStudentContext(courseId);
  const found = (await listMyEntries(studentId, courseId)).find((e) => e.template.id === templateId && e.template.mode === mode);
  if (!found) notFound();
  return <StudentSheet key={templateId} courseId={courseId} studentId={studentId} student={{ number: me.number, name: me.name }} template={found.template} entry={found.entry} />;
}
