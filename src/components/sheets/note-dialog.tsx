"use client";

import { Trash2 } from "lucide-react";
import { useState } from "react";
import { LoginEndedNotice } from "@/components/access/login-ended-notice";
import { formatSeoulDateTime } from "@/lib/format";
import { LIMITS } from "@/modules/sheets/types";
import { useDialogFocus } from "./use-dialog-focus";

// 셀 메모 창(ADR 0022 이슈 111). 학생은 읽기만 하고(view), 교사는 쓰고 지운다(edit).
// 교사 창의 저장·삭제는 부른 쪽이 API를 부르고 결과(오류 문구)를 돌려준다: 성공하면 null이다. 학생에게 보이는 메모는 서버가 결정 D로 이미 거른 것이다.

const BTN = "inline-flex min-h-touch items-center justify-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

type Common = { title: string; onClose: () => void };
type Props =
  | (Common & { mode: "view"; body: string; updatedAt: string })
  | (Common & {
      mode: "edit";
      /** 이 칸의 지금 메모(없으면 null) */
      note: { body: string; updatedAt: string } | null;
      /** 저장(만들기·고치기). 실패 문구를 돌려주고 성공하면 null */
      onSave: (body: string) => Promise<string | null>;
      /** 삭제. 실패 문구를 돌려주고 성공하면 null */
      onDelete: () => Promise<string | null>;
      /** 읽기 전용 학년도 등으로 쓸 수 없다 */
      disabled: boolean;
    });

export function NoteDialog(props: Props) {
  const [text, setText] = useState(props.mode === "edit" ? (props.note?.body ?? "") : "");
  const [busy, setBusy] = useState(false);
  // 저장·삭제가 도는 동안에는 닫지 않는다: 늦게 온 답이 그때 쓰던 칸이나 새로 연 메모 창을 덮는다(이슈 241)
  const close = () => {
    if (!busy) props.onClose();
  };
  const { sectionRef, onKeyDown } = useDialogFocus(close);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<string | null>) => {
    sectionRef.current?.focus(); // 누른 단추가 꺼져도 초점(Esc·Tab)이 창 안에 남게
    setBusy(true);
    setError(null);
    const failure = await action();
    setBusy(false);
    if (failure) setError(failure);
    else props.onClose();
  };

  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="메모 창 닫기" className="absolute inset-0 bg-fg/40" onClick={close} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={props.title} data-testid="note-dialog" className="outline-none absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg">
        <h2 className="font-semibold">{props.title}</h2>
        {props.mode === "view" ? (
          <>
            <p data-testid="note-body" className="whitespace-pre-wrap break-words rounded border border-line bg-bg-subtle p-3">
              {props.body}
            </p>
            <p className="text-head font-normal text-fg-muted">{formatSeoulDateTime(props.updatedAt)}</p>
            <div className="flex justify-end">
              <button type="button" onClick={props.onClose} className={BTN_PRIMARY}>
                닫기
              </button>
            </div>
          </>
        ) : (
          <>
            <textarea
              aria-label={`${props.title} 내용`}
              rows={5}
              value={text}
              maxLength={LIMITS.noteLength}
              disabled={props.disabled || busy}
              onChange={(e) => setText(e.target.value)}
              className="min-h-32 w-full rounded border border-line-strong bg-bg p-3 disabled:bg-bg-subtle disabled:text-fg-muted"
            />
            <p className="text-head font-normal text-fg-muted">
              {text.length} / {LIMITS.noteLength}자 · 채점이 끝난 뒤(포트폴리오는 바로) 학생에게 보입니다.
              {props.note && ` 마지막으로 고친 때 ${formatSeoulDateTime(props.note.updatedAt)}`}
            </p>
            {error && (
              <p role="alert" data-testid="note-error" className="rounded border border-danger p-3 text-danger">
                {error}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                {props.note && (
                  <button type="button" disabled={props.disabled || busy} onClick={() => void run(props.onDelete)} className={BTN}>
                    <Trash2 aria-hidden className="size-4" />
                    메모 지우기
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-3">
                <button type="button" disabled={busy} onClick={props.onClose} className={BTN}>
                  닫기
                </button>
                <button type="button" disabled={props.disabled || busy || text.trim() === "" || text === props.note?.body} onClick={() => void run(() => props.onSave(text))} className={BTN_PRIMARY}>
                  메모 저장
                </button>
              </div>
            </div>
          </>
        )}
        <LoginEndedNotice inDialog />
      </section>
    </div>
  );
}
