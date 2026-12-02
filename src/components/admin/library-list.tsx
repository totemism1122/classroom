import Link from "next/link";
import { formatSeoulDateTime } from "@/lib/format";
import type { LibraryItem } from "@/modules/courses/library-origin";
import { BTN, TD, TH } from "./ui";

// 공유 라이브러리 목록(이슈 #55·113, ADR 0014): 종류별(자료·소단원·시트 템플릿) 표. 제목·소유 교사·강좌·수정 시각만 보이고 학생 관련 값은 없다. 미리보기 화면에서 복사한다.

export type LibraryTab = "materials" | "units" | "templates";
const TABS: { kind: LibraryTab; label: string }[] = [
  { kind: "materials", label: "자료" },
  { kind: "units", label: "소단원·문항" },
  { kind: "templates", label: "시트 템플릿" },
];
const CAPTIONS: Record<LibraryTab, string> = { materials: "공유 자료", units: "공유 소단원", templates: "공유 시트 템플릿" };

export function LibraryList({ kind, items }: { kind: LibraryTab; items: LibraryItem[] }) {
  const base = `/admin/library`;
  return (
    <>
      <h1 className="text-2xl font-semibold">공유 라이브러리</h1>
      <p className="mt-1 text-fg-muted">다른 교사와 내가 만든 수업자료·소단원·문항·시트 템플릿입니다. 읽고 내 강좌로 복사할 수 있고, 원본은 만든 교사만 고칠 수 있습니다.</p>

      <nav aria-label="라이브러리 종류" className="mt-4 flex flex-wrap gap-2">
        {TABS.map((tab) => (
          <Link
            key={tab.kind}
            href={`${base}?kind=${tab.kind}`}
            aria-current={tab.kind === kind ? "page" : undefined}
            className={`inline-flex min-h-touch items-center rounded border px-4 ${tab.kind === kind ? "border-accent bg-accent-soft font-semibold" : "border-line-strong bg-bg hover:bg-accent-soft"}`}
          >
            {tab.label}
          </Link>
        ))}
      </nav>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">{CAPTIONS[kind]}</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>제목</th>
              <th scope="col" className={TH}>소유 교사</th>
              <th scope="col" className={TH}>강좌</th>
              <th scope="col" className={TH}>수정</th>
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr>
                <td colSpan={5} className={`${TD} text-fg-muted`}>
                  아직 공유된 항목이 없습니다.
                </td>
              </tr>
            )}
            {items.map((item) => (
              <tr key={item.id} data-testid="library-row">
                <td className={`${TD} font-semibold`}>{item.title}</td>
                <td className={TD}>{item.ownerEmail}</td>
                <td className={TD}>{item.courseLabel}</td>
                <td className={TD}>{formatSeoulDateTime(item.updatedAt)}</td>
                <td className={TD}>
                  <Link href={`${base}/${kind}/${item.id}`} aria-label={`${item.title} 미리보기`} className={BTN}>
                    미리보기
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
