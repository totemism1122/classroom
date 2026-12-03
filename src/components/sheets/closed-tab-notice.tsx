"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { opensAtText } from "@/components/access/tab-access-banner";
import { useTabAccess } from "@/components/access/use-tab-access";

// 수행평가 탭이 시간 밖일 때 목록·표 화면이 보이는 안내(ADR 0024 2절). 서버가 데이터를 읽지 않고 이 안내만 내보낸다.
// 다음 열림 시각은 서버의 access 응답으로 보이고(기기 시계를 믿지 않는다), 서버가 열렸다고 답하면 화면을 새로 읽어 이어서 쓰게 한다(이슈 145).
export function ClosedTabNotice({ courseId, tab, title }: { courseId: string; tab: "assessment" | "portfolio"; title: string }) {
  const router = useRouter();
  const access = useTabAccess(courseId, tab);
  const refreshed = useRef(false);
  const open = access.phase === "open" || access.phase === "closing";

  useEffect(() => {
    if (!open) {
      refreshed.current = false;
      return;
    }
    if (!refreshed.current) {
      refreshed.current = true;
      router.refresh(); // 서버가 이 탭이 열렸다고 답했다: 서버 화면을 다시 읽는다
    }
  }, [open, router]);

  return (
    <div role="status" data-testid="closed-tab-notice" className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">
      <p>지금은 {title}이(가) 열려 있는 시간이 아닙니다.</p>
      {access.sample && <p data-testid="closed-tab-opens-at" className="mt-1">{opensAtText(access.opensAtMs)}</p>}
    </div>
  );
}
