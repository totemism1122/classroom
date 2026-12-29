"use client";

import Link from "next/link";
import { useAccessPoll } from "@/components/access/use-tab-access";
import { DeadlineText } from "./deadline-text";

// 학생의 표 목록(수행평가·포트폴리오). 마감이 있는 과제는 마감 시각과 남은 시간을 보인다(ADR 0027 6절).
// 처음에는 서버가 그린 값을 쓰고, access 응답을 받으면 그 값(연장·변경 반영)으로 바꾼다. 마감이 있는 과제가 없으면 묻지 않는다.

type Item = { id: string; title: string; status: string; dueAt: string | null; duePassed: boolean };

export function SheetList({ courseId, mode, label, items }: { courseId: string; mode: "assessment" | "portfolio"; label: string; items: Item[] }) {
  const { data, receivedAtMs } = useAccessPoll(courseId, items.some((i) => i.dueAt !== null) ? [mode] : []);
  return (
    <ul className="mt-6 flex flex-col gap-2" aria-label={label}>
      {items.map((item) => (
        <li key={item.id}>
          <Link href={`/courses/${courseId}/${mode}/${item.id}`} data-testid="sheet-item" className="flex min-h-touch flex-col gap-1 rounded border border-line bg-bg p-4 hover:bg-accent-soft">
            <span className="min-w-0 break-words font-semibold">{item.title}</span>
            <span className="text-head font-normal text-fg-muted">{item.status}</span>
            <DeadlineText initialDueAt={item.dueAt} initialPassed={item.duePassed} data={data} receivedAtMs={receivedAtMs} templateId={item.id} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
