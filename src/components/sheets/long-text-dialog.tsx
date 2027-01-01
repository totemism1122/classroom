"use client";

import { useEffect, useRef, useState } from "react";
import { LoginEndedNotice } from "@/components/access/login-ended-notice";
import { SteadyTextarea } from "@/components/steady-textarea";
import { LIMITS } from "@/modules/sheets/types";
import { useDialogFocus } from "./use-dialog-focus";
import { readVisibleBox, type VisibleBox } from "./viewport";

// 긴 글 확장 편집창. 화상 키보드가 아래에서 올라오므로 창을 화면 위쪽에 붙인다. 글자는 바뀔 때마다 자동 저장 모듈로 넘어가고, 닫으면 바로 저장한다.
// readOnly이면 읽기만 한다(교사가 학생의 긴 글을 볼 때, 이슈 111).

type Props = {
  title: string;
  value: string;
  onChange: (value: string | null) => void;
  onClose: () => void;
  readOnly?: boolean;
};

export function LongTextDialog({ title, value, onChange, onClose, readOnly = false }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const { sectionRef, onKeyDown } = useDialogFocus(onClose, ref);
  // 화상 키보드가 올라와 보이는 영역이 줄면 창이 그 안에 들어가도록 높이를 맞춘다(글 상자가 줄어들어 글자 수와 완료가 가려지지 않는다).
  const [visible, setVisible] = useState<VisibleBox | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => setVisible(readVisibleBox());
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, []);
  useEffect(() => {
    const el = ref.current; // 초점은 useDialogFocus가 먼저 글 상자에 준다. 여기서는 커서만 글 끝으로 보낸다.
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="편집창 닫기" className="absolute inset-0 bg-fg/40" onClick={onClose} />
      <section ref={sectionRef} style={visible ? { top: visible.top, maxHeight: visible.height } : undefined} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="outline-none absolute inset-x-0 top-0 mx-auto flex max-w-reading flex-col gap-3 rounded-b border border-line bg-bg p-4 shadow-lg">
        <h2 className="font-semibold">{title}</h2>
        <SteadyTextarea
          ref={ref}
          aria-label={title}
          rows={8}
          value={value}
          maxLength={LIMITS.longTextLength}
          readOnly={readOnly}
          onChange={(text) => onChange(text === "" ? null : text)}
          className="min-h-0 w-full flex-1 rounded border border-line-strong bg-bg p-3"
        />
        <div className="flex items-center justify-between gap-3">
          <p className="text-head font-normal text-fg-muted">
            {value.length} / {LIMITS.longTextLength}자
          </p>
          <button type="button" onClick={onClose} className="inline-flex min-h-touch items-center justify-center rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover">
            완료
          </button>
        </div>
        <LoginEndedNotice inDialog />
      </section>
    </div>
  );
}
