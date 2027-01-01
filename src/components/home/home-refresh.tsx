"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useAccessPoll } from "@/components/access/use-tab-access";
import { nextHomeRefresh, openSignature } from "@/lib/home-refresh";
import { TIMED_STUDENT_TABS } from "@/lib/student-tabs";

const TABS = TIMED_STUDENT_TABS.map((t) => t.tab);

/** 홈을 열어 둔 사이에 탭이 열리거나 닫히면 목록을 다시 읽는다. served는 서버가 화면을 그릴 때의 openSignature다. 아무것도 그리지 않는다. */
export function HomeRefresh({ courseId, served }: { courseId: string; served: string }) {
  const router = useRouter();
  const { data } = useAccessPoll(courseId, TABS);
  const requested = useRef<string | null>(null);

  useEffect(() => {
    // 끊긴 동안에도 메뉴와 함께 보던 마지막 응답이 온다. 그때 읽으면 브라우저 오류 화면이 되므로, 돌아와 새 응답을 받을 때 읽는다.
    if (!data || !navigator.onLine) return;
    const next = nextHomeRefresh(served, openSignature(data.tabs), requested.current);
    requested.current = next.requested;
    if (next.refresh) router.refresh();
  }, [served, data, router]);

  return null;
}
