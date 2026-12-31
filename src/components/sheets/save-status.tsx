"use client";

import { useEffect, useState } from "react";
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

// 저장이 이만큼 답을 받지 못하면 「저장 중」으로 두지 않는다(이슈 330). 요청은 끊지 않는다: 요청 id(이슈 245)가 없어 다시 보내면 글·행이 어긋난다.
const SLOW_SAVE_MS = 20_000;

/** 지금의 저장이 답 없이 오래 걸리는가. 앞 저장의 답(version)이 오면 다시 센다. */
function useSlowSave({ state, entry }: SaveSnapshot): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (state !== "saving") return;
    const timer = setTimeout(() => setSlow(true), SLOW_SAVE_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [state, entry.version]);
  return slow;
}

export function SaveStatus({ snapshot, onRetry }: { snapshot: SaveSnapshot; onRetry: () => void }) {
  const { state, message } = snapshot;
  const slow = useSlowSave(snapshot);
  const bad = state === "conflict" || state === "rejected" || state === "closed" || state === "session_changed";
  const tone = bad ? "text-danger" : state === "offline" || state === "elsewhere" || slow ? "text-warning" : "text-fg-muted";
  const Icon = state === "saved" ? CheckCircle2 : slow || state === "offline" ? CloudOff : state === "saving" || state === "dirty" ? Loader2 : state === "locked" ? Lock : AlertTriangle;
  // 마감에 거부된 것은 closed의 문구만 달리한다(ADR 0027 6절). 「다시 시도」는 서버가 마감 전이라고 할 때만 보내므로 두지 않는다.
  const deadline = message === MESSAGES.deadline;
  const canRetry = !deadline && !snapshot.choice && (state === "conflict" || state === "rejected" || state === "closed" || state === "offline");
  // offline 중에서 인터넷이 끊긴 것이 아닌 것은 라벨을 달리한다.
  const offline = message === MESSAGES.unchecked ? "서버에 확인하지 못함 · 이 기기에 보관 중" : message === MESSAGES.loggedOut || message === MESSAGES.loggedOutHeld ? "로그인 끝남 · 이 기기에 보관 중" : LABEL.offline;
  const unanswered = snapshot.unstored ? "서버에 확인하지 못함" : "서버에 확인하지 못함 · 이 기기에 보관 중";
  const label = snapshot.choice ? "올리기·버리기를 골라 주세요" : deadline ? message : slow ? unanswered : state === "offline" ? offline : LABEL[state];
  // 제출·채점으로 잠긴 말은 아래 잠김 안내(sheet-locked)가 제출 시각과 함께 한다(이슈 271).
  const trouble = message && message !== MESSAGES.submitted && !deadline && !snapshot.choice && state !== "saved" ? message : null;
  // 다시 보내는 동안에는 직전 안내의 자리를 보이지 않게 남긴다. 줄이 사라졌다 나타나면 누르던 것이 움직인다(이슈 248).
  const retrying = state === "saving" || state === "dirty";
  const [held, setHeld] = useState<{ message: string | null; canRetry: boolean }>({ message: null, canRetry: false });
  if (!retrying && (held.message !== trouble || held.canRetry !== canRetry)) setHeld({ message: trouble, canRetry });
  const line = retrying ? held : { message: trouble, canRetry };
  const hidden = retrying ? "invisible" : "";
  // 「제출」과 같은 줄에서 남는 폭만 쓴다. 안내가 길어지면 이 안에서 줄을 바꾼다.
  return (
    <div className="flex min-w-0 flex-1 basis-0 flex-col items-end gap-1 text-right max-md:order-last max-md:basis-full">
      <div className="flex min-h-touch flex-wrap items-center justify-end gap-x-3 gap-y-1">
        {/* 「다시 시도」를 앞에 둔다: 보이지 않는 동안에도 상태 글자가 「제출」 옆에 붙어 있다 */}
        {line.canRetry && (
          <button type="button" onClick={onRetry} className={`inline-flex min-h-touch items-center rounded border border-line-strong bg-bg px-4 text-head hover:bg-accent-soft ${hidden}`}>
            다시 시도
          </button>
        )}
        <p role="status" data-testid="save-status" data-state={state} className={`inline-flex items-center gap-2 text-head ${tone}`}>
          <Icon aria-hidden className={`size-4 shrink-0 ${state === "saving" && !slow ? "animate-spin motion-reduce:animate-none" : ""}`} />
          {label}
        </p>
      </div>
      {line.message && <p className={`text-head font-normal ${tone} ${hidden}`}>{line.message}</p>}
    </div>
  );
}
