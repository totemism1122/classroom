"use client";

import { useCallback, useSyncExternalStore } from "react";
import { minutesLeft } from "@/lib/access-clock";
import { useTabAccess } from "./use-tab-access";

// 학생 탭의 남은 분(이슈 337). 자물쇠와 같은 access 응답을 함께 보므로 확인 요청이 늘지 않는다.
// 링크 이름을 바꾸지 않게 AppShell의 note 자리(aria-hidden)에 놓는다. 좁은 화면에서는 숨긴다.
export function TabTimeLeft({ courseId, tab }: { courseId: string; tab: "portfolio" | "assessment" }) {
  const { sample, poll } = useTabAccess(courseId, tab);
  const subscribe = useCallback((onTick: () => void) => {
    const timer = setInterval(onTick, 1_000);
    return () => clearInterval(timer);
  }, []);
  const minutes = useSyncExternalStore(
    subscribe,
    () => minutesLeft(sample, performance.now()),
    () => null,
  );
  if (poll.failed || minutes === null) return null;
  return (
    <span data-testid="tab-time-left" className="max-md:hidden">
      {minutes}분
    </span>
  );
}
