"use client";

import { useEffect } from "react";
import { holdHistory, setLeaveGuard } from "./leave-guard";

/** message가 있는 동안 beforeunload 경고와 셸 이동 확인을 켠다. null이면 끈다. */
export function useLeaveGuard(message: string | null): void {
  useEffect(() => {
    if (message === null) return;
    setLeaveGuard(message);
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = ""; // 일부 브라우저는 값이 있어야 경고를 띄운다. 문구는 브라우저가 정한다.
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      setLeaveGuard(null);
    };
  }, [message]);
}

/** message가 있는 동안 앱 안의 뒤로·앞으로 가기도 묻는다(useLeaveGuard 뒤에 함께 쓴다). */
export function useHistoryGuard(message: string | null): void {
  useEffect(() => {
    if (message === null) return;
    holdHistory(true);
    return () => holdHistory(false);
  }, [message]);
}

/**
 * 뒤로 가기/앞으로 가기 캐시(bfcache)에서 이 페이지가 되살아나면(event.persisted) 메모리에 있던 값(코드 쪽지, 임시 비밀번호)을 비운다.
 * 되살아난 화면에 지난 코드가 남아 있으면 "새로고침하면 사라진다"는 약속이 깨진다(절대 규칙 5, ADR 0016).
 */
export function useClearOnRestore(clear: () => void): void {
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) clear();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [clear]);
}
