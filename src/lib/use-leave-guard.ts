"use client";

import { useEffect } from "react";
import { setLeaveGuard } from "./leave-guard";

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
