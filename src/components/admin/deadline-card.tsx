"use client";

import { useState } from "react";
import { formatSeoulDateTime } from "@/lib/format";
import { formatSeoulMinute, seoulMinuteToIso } from "@/lib/time";
import { isPastInput, PAST_DUE_CONFIRM } from "./past-input";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL } from "./ui";

// 템플릿 편집기의 과제 마감(ADR 0027 6절). 한국 날짜·시각을 분 단위로 넣는다. 저장·삭제는 서버가 판정하고 여기는 입력만 한다.

type Props = { dueAt: string | null; disabled: boolean; onSave: (dueAt: string | null, done: string) => void };

export function DeadlineCard({ dueAt, disabled, onSave }: Props) {
  const [value, setValue] = useState(dueAt ? formatSeoulMinute(new Date(dueAt)) : "");
  const save = () => {
    if (isPastInput(value) && !window.confirm(PAST_DUE_CONFIRM)) return;
    onSave(seoulMinuteToIso(value), "마감을 저장했습니다.");
  };
  const clear = () => {
    if (!window.confirm("마감을 지울까요? 학생별 연장도 함께 지워집니다.")) return;
    setValue("");
    onSave(null, "마감을 지웠습니다.");
  };
  return (
    <section className={`${CARD} mt-4`} aria-label="과제 마감" data-testid="deadline-card">
      <h2 className="text-lg font-semibold">과제 마감</h2>
      <p className="mt-1 text-fg-muted">
        {dueAt ? `지금 마감: ${formatSeoulDateTime(dueAt)}` : "마감이 없습니다."} 마감 시각부터 학생은 쓰거나 제출할 수 없습니다. 자동 제출은 하지 않습니다.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className={LABEL}>마감 날짜·시각(한국 시각)</span>
          <input type="datetime-local" value={value} disabled={disabled} onChange={(e) => setValue(e.target.value)} className={INPUT} />
        </label>
        <button type="button" disabled={disabled || value === ""} onClick={save} className={BTN_PRIMARY}>
          마감 저장
        </button>
        {dueAt && (
          <button type="button" disabled={disabled} onClick={clear} className={BTN}>
            마감 지우기
          </button>
        )}
      </div>
    </section>
  );
}
