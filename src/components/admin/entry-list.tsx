import { GuardedLink } from "@/components/shell/guarded-link";
import type { EntryListItem } from "@/modules/sheets/teacher-entries";

// 채점 화면의 왼쪽 학생 목록(ADR 0040 8절). 쓰지 않은 학생(기록이 없음)은 보이지만 누를 수 없다.

type Props = { base: string; entries: EntryListItem[]; currentId: string };

const ROW = "flex min-h-touch items-center gap-2 px-2 py-1";

export function EntryList({ base, entries, currentId }: Props) {
  return (
    <nav aria-label="학생 목록">
      <ul className="border-t border-line">
        {entries.map((e) => {
          const content = (
            <>
              <span className="min-w-0 flex-1 break-words">
                {e.number}번 {e.name ?? "-"}
                {e.movedAway && <span className="ml-1 text-head font-normal text-fg-muted">(이동)</span>}
                {e.inactive && <span className="ml-1 text-head font-normal text-fg-muted">(비활성)</span>}
              </span>{" "}
              <span className="shrink-0 text-right text-head font-normal text-fg-muted">
                {e.label}
                {e.score !== null && ` · ${e.score}점`}
              </span>
            </>
          );
          const current = e.entryId === currentId;
          return (
            <li key={e.studentId} className="border-b border-line">
              {e.entryId === null ? (
                <span role="link" aria-disabled="true" data-testid="grade-student" className={`${ROW} text-fg-muted`}>
                  {content}
                </span>
              ) : current ? (
                <span aria-current="page" data-selected data-testid="grade-student" className={`${ROW} bg-accent-soft font-semibold`}>
                  {content}
                </span>
              ) : (
                <GuardedLink href={`${base}/${e.entryId}`} prefetch={false} data-testid="grade-student" className={`${ROW} hover:bg-accent-soft focus-visible:-outline-offset-2`}>
                  {content}
                </GuardedLink>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
