"use client";

import { useState } from "react";
import { formatSeoulDateTime } from "@/lib/format";
import { formatSeoulMinute, seoulMinuteToIso } from "@/lib/time";
import { extensionWarning } from "./past-input";
import { BTN, INPUT } from "./ui";

// 학생 한 명의 과제 마감 연장(ADR 0027 2절): 현재 실제 마감, 연장 지정·취소.

type Props = {
  who: string;
  /** 과제의 원래 마감 */
  templateDueAt: string;
  /** 연장을 반영한 실제 마감 */
  dueAt: string | null;
  extendedUntil: string | null;
  disabled: boolean;
  /** null이면 취소 */
  onChange: (until: string | null) => void;
};

export function ExtensionCell({ who, templateDueAt, dueAt, extendedUntil, disabled, onChange }: Props) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const open = () => {
    setValue(dueAt ? formatSeoulMinute(new Date(dueAt)) : "");
    setEditing(true);
  };
  const save = () => {
    const warning = extensionWarning(value, { dueAt: templateDueAt, extendedUntil });
    if (warning && !window.confirm(warning)) return;
    setEditing(false);
    onChange(seoulMinuteToIso(value));
  };
  return (
    <div className="flex flex-col gap-2">
      <span data-testid="entry-due">
        {formatSeoulDateTime(dueAt)}
        {/* 원래 마감 이전으로 저장한 연장은 효과가 없으므로 표시하지 않는다. */}
        {extendedUntil && dueAt !== templateDueAt && <span className="ml-2 rounded border border-line px-2 text-head font-normal text-fg-muted">연장</span>}
      </span>
      {editing ? (
        <div className="flex flex-wrap gap-2">
          <input type="datetime-local" aria-label={`${who} 연장 시각`} value={value} onChange={(e) => setValue(e.target.value)} className={INPUT} />
          <button type="button" disabled={disabled || value === ""} onClick={save} className={BTN}>
            저장
          </button>
          <button type="button" onClick={() => setEditing(false)} className={BTN}>
            닫기
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={disabled} onClick={open} aria-label={`${who} 마감 연장`} className={BTN}>
            연장
          </button>
          {extendedUntil && (
            <button type="button" disabled={disabled} onClick={() => onChange(null)} aria-label={`${who} 연장 취소`} className={BTN}>
              연장 취소
            </button>
          )}
        </div>
      )}
    </div>
  );
}
