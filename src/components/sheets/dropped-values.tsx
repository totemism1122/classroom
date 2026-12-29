"use client";

import { useRef, useState } from "react";
import type { DroppedValue } from "@/modules/sheets/client/autosave";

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
      setResult("복사하지 못했습니다. 선택된 글을 길게 눌러 복사하세요.");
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

type Props = { values: DroppedValue[]; onClose: () => void; heading?: string; name?: string; testId?: string };

export function DroppedValues({ values, onClose, heading = "템플릿이 바뀌어 표에서 빠진 값:", name = "표에서 빠진 값", testId = "dropped-values" }: Props) {
  if (values.length === 0) return null;
  return (
    <div role="region" aria-label={name} data-testid={testId} className="rounded border border-warning p-3 text-warning">
      <p className="font-semibold">{heading}</p>
      <ul className="mt-2 flex flex-col gap-3">
        {values.map((value, n) => (
          <Value key={`${value.rowId}|${value.key}|${n}`} value={value} />
        ))}
      </ul>
      <button type="button" onClick={() => window.confirm(CLOSE_CONFIRM) && onClose()} className={`mt-3 ${BUTTON}`}>
        닫기
      </button>
    </div>
  );
}
