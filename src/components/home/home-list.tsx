import Link from "next/link";
import { formatDeadline, formatSeoulDateTime } from "@/lib/format";
import { CATEGORY_LABELS } from "@/lib/material-kinds";

// 학생 홈의 왼쪽 목록(ADR 0040 5절): 지금 할 것 · 새로 올라온 것 · 다음에 열리는 것. 빈 묶음은 그리지 않는다.

export type HomeItem = { key: string; href: string; title: string; detail: string | null };
export type HomeGroup = { id: string; title: string; items: HomeItem[] };

export const todoItem = (courseId: string, t: { id: string; title: string; dueAt: string | null }): HomeItem => ({
  key: t.id,
  href: `/courses/${courseId}/assessment/${t.id}`,
  title: t.title,
  detail: t.dueAt && `마감 ${formatDeadline(t.dueAt)}`,
});

export const materialItem = (courseId: string, m: { id: string; title: string; category: keyof typeof CATEGORY_LABELS; updatedAt: string }): HomeItem => ({
  key: m.id,
  href: `/courses/${courseId}/materials/${m.id}`,
  title: m.title,
  detail: `${CATEGORY_LABELS[m.category]} · ${formatSeoulDateTime(m.updatedAt)}`,
});

export const opensItem = (courseId: string, t: { tab: string; label: string; opensAt: string | null }): HomeItem => ({
  key: t.tab,
  href: `/courses/${courseId}/${t.tab}`,
  title: t.label,
  detail: t.opensAt ? `${formatSeoulDateTime(t.opensAt)}에 열림` : "선생님이 열어 주시면 열립니다",
});

export function HomeList({ groups }: { groups: HomeGroup[] }) {
  return groups
    .filter((group) => group.items.length > 0)
    .map((group) => (
      <section key={group.id} aria-labelledby={`home-${group.id}`} className="mb-6">
        <h2 id={`home-${group.id}`} className="text-head text-fg-muted">
          {group.title}
        </h2>
        <ul className="mt-2 divide-y divide-line border-y border-line">
          {group.items.map((item) => (
            <li key={item.key}>
              <Link href={item.href} className="flex min-h-touch flex-col justify-center gap-1 px-3 py-2 hover:bg-accent-soft focus-visible:-outline-offset-2">
                <span className="min-w-0 break-words font-semibold">{item.title}</span>
                {item.detail && <span className="text-head font-normal text-fg-muted">{item.detail}</span>}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    ));
}
