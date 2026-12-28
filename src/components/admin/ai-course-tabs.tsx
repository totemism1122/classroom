import { GuardedLink } from "@/components/shell/guarded-link";
import { BTN } from "./ui";

// 강좌 AI 화면 두 곳(설정·질문 기록)을 오가는 링크. 지금 화면은 선택 표시(aria-current).
export function AiCourseTabs({ courseId, current }: { courseId: string; current: "settings" | "threads" }) {
  const items = [
    { key: "settings", label: "설정", href: `/admin/courses/${courseId}/ai/settings` },
    { key: "threads", label: "질문 기록", href: `/admin/courses/${courseId}/ai/threads` },
  ] as const;
  return (
    <nav aria-label="AI 화면" className="mt-4 flex flex-wrap gap-2">
      {items.map((item) => (
        <GuardedLink
          key={item.key}
          href={item.href}
          aria-current={item.key === current ? "page" : undefined}
          className={`${BTN} ${item.key === current ? "border-accent bg-accent-soft font-semibold" : ""}`}
        >
          {item.label}
        </GuardedLink>
      ))}
    </nav>
  );
}
