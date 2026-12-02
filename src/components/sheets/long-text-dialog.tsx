"use client";

import { useEffect, useRef } from "react";
import { LIMITS } from "@/modules/sheets/types";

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
  useEffect(() => {
    const el = ref.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  return (
    <div className="fixed inset-0 z-50" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <button type="button" tabIndex={-1} aria-label="편집창 닫기" className="absolute inset-0 bg-fg/40" onClick={onClose} />
      <section role="dialog" aria-modal="true" aria-label={title} className="absolute inset-x-0 top-0 mx-auto flex max-w-reading flex-col gap-3 rounded-b border border-line bg-bg p-4 shadow-lg">
        <h2 className="font-semibold">{title}</h2>
        <textarea
          ref={ref}
          aria-label={title}
          rows={8}
          value={value}
          maxLength={LIMITS.longTextLength}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
          className="min-h-48 w-full rounded border border-line-strong bg-bg p-3"
        />
        <div className="flex items-center justify-between gap-3">
          <p className="text-head font-normal text-fg-muted">
            {value.length} / {LIMITS.longTextLength}자
          </p>
          <button type="button" onClick={onClose} className="inline-flex min-h-touch items-center justify-center rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover">
            완료
          </button>
        </div>
      </section>
    </div>
  );
}
