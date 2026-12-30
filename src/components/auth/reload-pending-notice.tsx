"use client";

import { useEffect, useState } from "react";
import { useReloadPending } from "@/lib/screen-cache";

// 로그인 화면이 새로 읽히기로 정해졌는데 망이 끊기면, WebKit은 앞 문서를 남긴 채 잠겨 있다(이슈 302).
// 잠금만 풀면 앞사람의 화면이 캐시에 남으므로, 안내하고 다시 연결되면 한 번 더 읽는다. 평소의 짧은 새로 읽기에는 뜨지 않게 늦춘다.
const NOTICE_DELAY_MS = 2000;

export function ReloadPendingNotice() {
  const pending = useReloadPending();
  const [late, setLate] = useState(false);

  useEffect(() => {
    if (!pending) return;
    const retry = () => window.location.reload();
    const timer = window.setTimeout(() => setLate(true), NOTICE_DELAY_MS);
    window.addEventListener("online", retry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [pending]);

  if (!pending) return null;
  return (
    <p role="status" className="font-semibold">
      {late ? "화면을 새로 읽는 중입니다. 계속되면 새로 고침해 주세요." : ""}
    </p>
  );
}
