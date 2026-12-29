"use client";

import { useEffect, useState } from "react";
import { registerBeforeLogout } from "@/lib/logout-hooks";
import { onSessionChange } from "@/lib/session-channel";
import type { PendingRecord } from "@/modules/sheets/client/offline-store";
import type { FlushOutcome } from "@/modules/sheets/client/sync";
import { getPendingSync } from "@/modules/sheets/client/sync-singleton";
import { DroppedValues } from "./dropped-values";
import { movedValues } from "./moved-values";

// 학생 화면 어디에서든 기기에 보관된 변경을 챙긴다(ADR 0022 결정 J·O): 들어올 때·온라인으로 돌아올 때·탭이 다시 보일 때 보내고,
// 7일 지난 보관분을 지우며, 로그아웃 직전에 마지막으로 보내 본다(수 초 안에). 못 보냈거나 남은 것을 확인하지 못했으면 경고하고 기기에 남긴다(같은 학생이 같은 반에 다시 들어오면 보낸다).
// 반을 옮긴 학생의 옛 반 보관분은 보내지 않고 글을 보여 주기만 한다(이슈 232).
// 이미 제출·채점된 기록이라 버린 변경이 있으면 알린다. 다른 탭에서 로그인·로그아웃이 있었으면 이 탭을 새로 고친다(옛 학생 화면 방지, 보조 수단. 서버가 기대 학생 헤더로 막는다).
// 보관분은 학생 id로만 찾으므로 다른 학생의 것은 건드리지 않는다.

const LOGOUT_FLUSH_MS = 5000;
// 마감에 거부된 내용은 다시 로그인해도 마감 뒤에는 보내지 않는다(ADR 0027 6절).
const DEADLINE_NOTE = "마감이 지난 과제는 선생님이 연장해야 올릴 수 있습니다.";

const RESEND_NOTE = "이 반에 다시 로그인할 때 다시 보냅니다. 그 전에 반을 옮기면 보내지 않고, 적은 글을 보고 복사만 할 수 있습니다.";
const MOVED_MESSAGE = "이전에 듣던 반에 쓴 글입니다. 서버에 저장되지 않았습니다. 이 기기에만 7일 동안 남으니 필요하면 복사하세요.";

function unsentWarning(outcome: FlushOutcome | "timeout"): string | null {
  if (outcome === "timeout" || outcome.unknown) return `남은 변경을 확인하지 못했습니다. 이 기기에 보관된 내용이 있을 수 있고, ${RESEND_NOTE} ${DEADLINE_NOTE}`;
  if (outcome.remaining > 0) return `아직 서버에 보내지 못한 내용이 이 기기에 보관되어 있습니다. 이대로 로그아웃해도 남습니다. ${RESEND_NOTE} ${DEADLINE_NOTE}`;
  return null;
}

export function warningFor(outcome: FlushOutcome | "timeout"): string | null {
  const lost = outcome !== "timeout" && outcome.lost > 0 ? `표에서 빠진 글 ${outcome.lost}개는 서버에 저장되지 않았고 이 기기에만 7일 동안 남습니다. 필요하면 먼저 복사하세요.` : null;
  const unkept = outcome !== "timeout" && outcome.lostUnsaved ? "표에서 빠진 글 중 이 기기에도 저장하지 못한 것이 있습니다. 로그아웃하면 사라지니 먼저 복사하세요." : null;
  const parts = [unsentWarning(outcome), lost, unkept].filter((part) => part !== null);
  return parts.length > 0 ? `${parts.join(" ")} 로그아웃할까요?` : null;
}

export function PendingSyncRunner({ studentId, courseId }: { studentId: string; courseId: string }) {
  const [notice, setNotice] = useState<string | null>(null);
  const [moved, setMoved] = useState<PendingRecord[]>([]);

  useEffect(() => {
    const sync = getPendingSync();
    const run = () =>
      void sync.flushAll(studentId, courseId).then((outcome) => {
        if (outcome.discarded > 0) setNotice(`보내지 못한 변경 ${outcome.discarded}개를 버렸습니다. 이미 제출한 기록은 고칠 수 없습니다.`);
        if (outcome.sessionChanged) setNotice("다른 학생으로 로그인되어 있습니다. 새로 고침하세요.");
      });
    void sync.purgeExpired().then(async () => {
      run();
      setMoved((await sync.elsewhere(studentId, courseId)).filter((record) => movedValues([record]).length > 0));
    });

    const onVisible = () => document.visibilityState === "visible" && run();
    window.addEventListener("online", run);
    document.addEventListener("visibilitychange", onVisible);
    const offChannel = onSessionChange(() => window.location.reload());
    const unregister = registerBeforeLogout(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOGOUT_FLUSH_MS);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          sync.flushAll(studentId, courseId, controller.signal),
          new Promise<"timeout">((resolve) => {
            timeout = setTimeout(() => resolve("timeout"), LOGOUT_FLUSH_MS + 1000); // 응답 없이 멈춘 요청에도 로그아웃이 끝없이 기다리지 않는다
          }),
        ]);
        return warningFor(outcome);
      } finally {
        clearTimeout(timer);
        clearTimeout(timeout);
      }
    });
    return () => {
      window.removeEventListener("online", run);
      document.removeEventListener("visibilitychange", onVisible);
      offChannel();
      unregister();
    };
  }, [studentId, courseId]);

  const close = () => {
    void getPendingSync().discard(studentId, moved);
    setMoved([]);
  };
  return (
    <>
      {notice && (
        <p role="status" data-testid="sync-notice" className="mb-4 rounded border border-warning p-3 text-warning">
          {notice}
        </p>
      )}
      {moved.length > 0 && (
        <div className="mb-4">
          <DroppedValues values={movedValues(moved)} onClose={close} message={MOVED_MESSAGE} name="이전 반에 쓴 글" testId="moved-drafts" />
        </div>
      )}
    </>
  );
}
