"use client";

import { useEffect } from "react";
import { registerBeforeLogout } from "@/lib/logout-hooks";
import { getPendingSync } from "@/modules/sheets/client/sync-singleton";

// 학생 화면 어디에서든 기기에 보관된 변경을 챙긴다(ADR 0022 결정 J): 들어올 때·온라인으로 돌아올 때·탭이 다시 보일 때 보내고,
// 7일 지난 보관분을 지우며, 로그아웃 직전에 마지막으로 보내 본다. 못 보낸 것이 있으면 경고하고 기기에 남긴다(같은 학생이 다시 들어오면 보낸다).
// 화면에는 아무것도 그리지 않는다. 보관분은 학생 id로만 찾으므로 다른 학생의 것은 건드리지 않는다.

export function PendingSyncRunner({ studentId, courseId }: { studentId: string; courseId: string }) {
  useEffect(() => {
    const sync = getPendingSync();
    const run = () => void sync.flushAll(studentId, courseId);
    void sync.purgeExpired().then(run);

    const onVisible = () => document.visibilityState === "visible" && run();
    window.addEventListener("online", run);
    document.addEventListener("visibilitychange", onVisible);
    const unregister = registerBeforeLogout(async () => {
      const { remaining } = await sync.flushAll(studentId, courseId);
      return remaining > 0 ? "아직 서버에 보내지 못한 내용이 이 기기에 보관되어 있습니다. 이대로 로그아웃하면 같은 번호로 다시 로그인할 때 보냅니다. 로그아웃할까요?" : null;
    });
    return () => {
      window.removeEventListener("online", run);
      document.removeEventListener("visibilitychange", onVisible);
      unregister();
    };
  }, [studentId, courseId]);
  return null;
}
