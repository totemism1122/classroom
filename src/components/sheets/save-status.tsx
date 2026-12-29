"use client";

import { AlertTriangle, CheckCircle2, CloudOff, Loader2, Lock } from "lucide-react";
import { MESSAGES, type SaveSnapshot, type SaveState } from "@/modules/sheets/client/autosave";

// 저장 상태 표시(저장됨·저장 중·오프라인·충돌 …). 상태가 바뀌면 스크린리더에도 읽힌다(role=status).

const LABEL: Record<SaveState, string> = {
  saved: "저장됨",
  dirty: "저장 대기 중",
  saving: "저장 중…",
  offline: "오프라인 · 이 기기에 보관 중",
  conflict: "충돌 · 다른 곳에서 바뀌었습니다",
  closed: "지금은 작성할 수 없는 시간입니다",
  locked: "읽기 전용",
  rejected: "저장하지 못했습니다",
  session_changed: "다른 학생으로 로그인됨",
  elsewhere: "다른 탭에 저장 전 글이 있습니다",
};

export function SaveStatus({ snapshot, onRetry }: { snapshot: SaveSnapshot; onRetry: () => void }) {
  const { state, message } = snapshot;
  const bad = state === "conflict" || state === "rejected" || state === "closed" || state === "session_changed";
  const tone = bad ? "text-danger" : state === "offline" || state === "elsewhere" ? "text-warning" : "text-fg-muted";
  const Icon = state === "saved" ? CheckCircle2 : state === "saving" || state === "dirty" ? Loader2 : state === "offline" ? CloudOff : state === "locked" ? Lock : AlertTriangle;
  // 마감에 거부된 것은 closed의 문구만 달리한다(ADR 0027 6절). 「다시 시도」는 서버가 마감 전이라고 할 때만 보내므로 두지 않는다.
  const deadline = message === MESSAGES.deadline;
  const canRetry = !deadline && !snapshot.choice && (state === "conflict" || state === "rejected" || state === "closed" || state === "offline");
  // offline 중에서 인터넷이 끊긴 것이 아닌 것은 라벨을 달리한다.
  const offline = message === MESSAGES.unchecked ? "서버에 확인하지 못함 · 이 기기에 보관 중" : message === MESSAGES.loggedOut || message === MESSAGES.loggedOutHeld ? "로그인 끝남 · 이 기기에 보관 중" : LABEL.offline;
  const label = snapshot.choice ? "올리기·버리기를 골라 주세요" : deadline ? message : state === "offline" ? offline : LABEL[state];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <p role="status" data-testid="save-status" data-state={state} className={`inline-flex items-center gap-2 text-head ${tone}`}>
        <Icon aria-hidden className={`size-4 shrink-0 ${state === "saving" ? "animate-spin motion-reduce:animate-none" : ""}`} />
        {label}
      </p>
      {message && !deadline && !snapshot.choice && state !== "saved" && <p className={`text-head font-normal ${tone}`}>{message}</p>}
      {canRetry && (
        <button type="button" onClick={onRetry} className="inline-flex min-h-touch items-center rounded border border-line-strong bg-bg px-4 text-head hover:bg-accent-soft">
          다시 시도
        </button>
      )}
    </div>
  );
}
