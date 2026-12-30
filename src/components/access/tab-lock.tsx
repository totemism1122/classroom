"use client";

import { Lock } from "lucide-react";
import type { AccessTab } from "@/modules/access";
import { useTabAccess } from "./use-tab-access";

// 학생 메뉴의 자물쇠(이슈 307). 판정은 서버의 GET access이고, 아직 모르거나 마지막 확인이 실패했으면 아무것도 보이지 않는다.
// 수행평가만 닫히면 읽기도 막히고 다른 탭은 읽기가 된다(ADR 0024 2절).

export function TabLock({ courseId, tab }: { courseId: string; tab: AccessTab }) {
  const { phase, poll } = useTabAccess(courseId, tab);
  if (phase !== "closed" || poll.failed) return null;
  const text = tab === "assessment" ? "닫힘, 지금은 볼 수 없음" : "닫힘, 읽기만 됨";
  return (
    <span data-testid="tab-lock" title={text} className="absolute -bottom-1 -right-2 rounded-full bg-bg p-0.5 text-warning">
      <Lock aria-hidden className="size-3" />
      <span className="sr-only">{text}</span>
    </span>
  );
}
