"use client";

import { Lock, PencilOff } from "lucide-react";
import { useTabAccess } from "./use-tab-access";

// 학생 메뉴의 닫힘 표시(이슈 307). 판정은 서버의 GET access이고, 아직 모르거나 마지막 확인이 실패했으면 아무것도 보이지 않는다.
// 서버가 막는 두 탭에만 붙인다: 수행평가는 읽기도 막히고(자물쇠), 포트폴리오는 쓰기만 멈춘다(빗금 친 연필과 「읽기만」). 수업자료·연습문제는 닫혀도 막는 것이 없다(ADR 0024 2절).

type LockedTab = "portfolio" | "assessment";

const MARKS = {
  assessment: { Icon: Lock, text: "닫힘, 지금은 볼 수 없음" },
  portfolio: { Icon: PencilOff, text: "닫힘, 읽기만 됨" },
} as const;

function useClosed(courseId: string, tab: LockedTab): boolean {
  const { phase, poll } = useTabAccess(courseId, tab);
  return phase === "closed" && !poll.failed;
}

/** 아이콘에 겹치는 표시와 낭독기용 말 */
export function TabLock({ courseId, tab }: { courseId: string; tab: LockedTab }) {
  if (!useClosed(courseId, tab)) return null;
  const { Icon, text } = MARKS[tab];
  return (
    <span data-testid="tab-lock" title={text} className="absolute -bottom-1 -right-2 rounded-full bg-bg p-0.5 text-warning">
      <Icon aria-hidden className="size-3" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/** 펼친 메뉴에서 눈으로 읽는 말. 낭독기는 TabLock의 말을 읽는다. */
export function ReadOnlyNote({ courseId }: { courseId: string }) {
  return useClosed(courseId, "portfolio") ? "읽기만" : null;
}
