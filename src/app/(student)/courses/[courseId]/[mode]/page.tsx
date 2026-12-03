import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClosedTabNotice } from "@/components/sheets/closed-tab-notice";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { listMyEntries } from "@/modules/sheets/entries";
import { SHEET_MODES, type SheetMode } from "@/modules/sheets/types";
import { now } from "@/lib/time";

// 학생의 수행평가·포트폴리오 목록(이슈 108). 첫 await는 화면 가드이고, 목록은 내 엔트리 조건(학생 id)으로만 읽는다(절대 규칙 2).
// 게시·미보관·관찰기록 표가 아닌 템플릿만 온다(listMyEntries). 수행평가가 시간 밖이면 목록을 읽지 않고 안내만 보인다(API와 같은 규칙, ADR 0024 2절).

const TITLE: Record<SheetMode, string> = { assessment: "수행평가", portfolio: "포트폴리오" };
const STATUS: Record<SheetMode, Record<string, string>> = {
  assessment: { empty: "시작 전", draft: "작성 중 (아직 제출하지 않음)", submitted: "제출함", graded: "채점 완료" },
  portfolio: { empty: "시작 전", draft: "작성 중", submitted: "작성 중", graded: "작성 중" },
};

export async function generateMetadata({ params }: { params: Promise<{ mode: string }> }): Promise<Metadata> {
  const { mode } = await params;
  return { title: SHEET_MODES.includes(mode as SheetMode) ? TITLE[mode as SheetMode] : "표" };
}

export default async function SheetListPage({ params }: { params: Promise<{ courseId: string; mode: string }> }) {
  const { courseId, mode } = await params;
  const { studentId } = await requireStudentPage(courseId);
  if (!SHEET_MODES.includes(mode as SheetMode)) notFound();
  const sheetMode = mode as SheetMode;
  const closedTabs = await closedSheetTabs(courseId, now());
  const closed = closedTabs.includes(sheetMode);
  const items = closed ? [] : (await listMyEntries(studentId, courseId, closedTabs)).filter((e) => e.template.mode === sheetMode);

  return (
    <>
      <h1 className="text-2xl font-semibold">{TITLE[sheetMode]}</h1>
      {closed ? (
        <ClosedTabNotice courseId={courseId} tab={sheetMode} title={TITLE[sheetMode]} />
      ) : items.length === 0 ? (
        <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">아직 열린 {TITLE[sheetMode]}이(가) 없습니다.</p>
      ) : (
        <ul className="mt-6 flex flex-col gap-2" aria-label={`${TITLE[sheetMode]} 목록`}>
          {items.map(({ template, entry }) => (
            <li key={template.id}>
              <Link href={`/courses/${courseId}/${sheetMode}/${template.id}`} data-testid="sheet-item" className="flex min-h-touch flex-col gap-1 rounded border border-line bg-bg p-4 hover:bg-accent-soft">
                <span className="min-w-0 break-words font-semibold">{template.title}</span>
                <span className="text-head font-normal text-fg-muted">{STATUS[sheetMode][entry.status]}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
