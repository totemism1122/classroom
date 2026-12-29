"use client";

import { useEffect, useRef, useState } from "react";
import { seoulParts } from "@/lib/time";
import type { DroppedValue } from "@/modules/sheets/client/autosave";
import { purgeableFrom } from "@/modules/sheets/client/offline-store";

// 서버에 저장하지 못한 글·값: 양식이 바뀌어 표에서 빠진 것(이슈 207), 옮기기 전 반에 쓴 것(이슈 232). 전문을 보이고 복사할 수 있으며 학생이 닫을 때까지 남는다.

const BUTTON = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 text-head text-fg hover:bg-accent-soft";
const CLOSE_CONFIRM = "닫으면 여기 있는 글이 지워지고 되돌릴 수 없습니다. 닫을까요?";

function Value({ value }: { value: DroppedValue }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [result, setResult] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value.text);
      setResult("복사했습니다.");
    } catch {
      ref.current?.select();
      setResult("복사하지 못했습니다. 선택된 글을 직접 복사하세요.");
    }
  };
  return (
    <li className="flex flex-col gap-1">
      <p>
        {value.label} <span className="text-head font-normal">({value.reason})</span>
      </p>
      <textarea ref={ref} readOnly aria-label={`${value.label}에 썼던 글`} rows={3} value={value.text} className="w-full rounded border border-line-strong bg-bg p-3 text-fg" />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void copy()} className={BUTTON}>
          복사
        </button>
        <span role="status" className="text-head font-normal">
          {result}
        </span>
      </div>
    </li>
  );
}

/** 마지막으로 고친(떼어 낸) 시각으로부터 지워질 수 있는 날(서울) */
export function expiryText(updatedAt: number): string {
  const [, month, day] = seoulParts(new Date(purgeableFrom(updatedAt))).date.split("-").map(Number);
  return `${month}월 ${day}일부터 지워질 수 있습니다. 지금 복사하세요.`;
}

const kept = (since?: number) => ["템플릿이 바뀌어 표에서 빠진 값입니다. 서버에 저장되지 않았습니다.", since === undefined ? "필요하면 복사하세요." : expiryText(since)].join(" ");
const UNSAVED = "템플릿이 바뀌어 표에서 빠진 값입니다. 서버에도 이 기기에도 저장되지 않았습니다. 이 화면을 벗어나면 사라지니 지금 복사하세요.";

type Props = { values: DroppedValue[]; unsaved?: boolean; focus?: unknown; onFocused?: () => void; onClose: () => void; since?: number; message?: string; more?: boolean; confirm?: string; name?: string; testId?: string };

/** focus: 긴 글 창이 저절로 닫혔을 때 바뀐다. 그때 초점을 이 상자로 옮긴다. */
export function DroppedValues({ values, unsaved = false, focus = null, onFocused, onClose, since, message = kept(since), more = false, confirm = CLOSE_CONFIRM, name = "표에서 빠진 값", testId = "dropped-values" }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const shown = values.length > 0 || more; // more: 글은 없어도 알릴 것이 있다
  useEffect(() => {
    if (!focus || !shown) return;
    box.current?.focus();
    onFocused?.(); // 한 번만 옮긴다: 다음에 상자가 다시 생겨도 쓰던 칸에서 초점을 빼앗지 않는다
  }, [focus, shown, onFocused]);
  if (!shown) return null;
  return (
    <div ref={box} tabIndex={-1} role="region" aria-label={name} data-testid={testId} className="rounded border border-warning p-3 text-warning">
      <p role="status" className="font-semibold">
        {unsaved ? UNSAVED : message}
      </p>
      <ul className="mt-2 flex flex-col gap-3">
        {values.map((value, n) => (
          <Value key={`${value.rowId}|${value.key}|${n}`} value={value} />
        ))}
      </ul>
      <button type="button" onClick={() => window.confirm(confirm) && onClose()} className={`mt-3 ${BUTTON}`}>
        닫기
      </button>
    </div>
  );
}
