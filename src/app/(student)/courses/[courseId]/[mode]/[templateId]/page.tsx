import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ClosedTabNotice } from "@/components/sheets/closed-tab-notice";
import { StudentSheet } from "@/components/sheets/student-sheet";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { listMyEntries } from "@/modules/sheets/entries";
import { getStudentContext } from "../../student-context";
import { SHEET_MODES } from "@/modules/sheets/types";
import { now } from "@/lib/time";

export const metadata: Metadata = { title: "표 작성" };

// 학생 그리드 화면(이슈 108, ADR 0022). 첫 await는 화면 가드다. 템플릿과 내 엔트리는 학생 id 조건으로만 읽고(listMyEntries),
// 내 강좌의 게시된 템플릿이 아니거나 주소의 mode가 템플릿과 다르면 404다. 저장·제출은 화면이 API(requireStudent 가드)로 한다.
// 수행평가가 시간 밖이면 표를 읽지 않고 안내만 보인다(API의 한 건 읽기 423과 같은 규칙, ADR 0024 2절). 이미 저장한 엔트리는 그대로 있고 자동 제출은 없다.
export default async function SheetPage({ params }: { params: Promise<{ courseId: string; mode: string; templateId: string }> }) {
  const { courseId, mode, templateId } = await params;
  const { studentId } = await requireStudentPage(courseId);
  if (!SHEET_MODES.some((m) => m === mode)) notFound();
  const me = await getStudentContext(courseId);
  const closedTabs = await closedSheetTabs(courseId, now());
  if (closedTabs.some((t) => t === mode)) return <ClosedTabNotice courseId={courseId} tab="assessment" title="수행평가" />;
  const found = (await listMyEntries(studentId, courseId, closedTabs)).find((e) => e.template.id === templateId && e.template.mode === mode);
  if (!found) notFound();
  return <StudentSheet key={templateId} courseId={courseId} studentId={studentId} student={{ number: me.number, name: me.name }} template={found.template} entry={found.entry} dueAt={found.dueAt} duePassed={found.duePassed} />;
}
