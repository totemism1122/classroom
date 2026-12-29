"use client";

import { useRef, useState } from "react";
import { patchJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import type { DatesPreview, SchoolYearView } from "@/modules/courses/school-years";
import { BTN, BTN_PRIMARY, INPUT, LABEL } from "./ui";

// 학년도 날짜 고치기(ADR 0034, owner 전용 — 호출하는 화면이 isOwner일 때만 그린다).
// 저장 전에 반드시 영향(남은 수업일·AI 하루 상한)을 받아 보여 준다. 날짜를 다시 바꾸면 미리보기부터 다시 한다.

const LEAVE_MESSAGE = "저장하지 않은 학년도 날짜가 있습니다. 이동하면 사라집니다. 이동할까요?";
const effectText = (effect: DatesPreview["before"]) => `이번 달 남은 수업일 ${effect.remainingSchoolDays}일, 오늘 전체 상한 $${effect.todayCapUsd.toFixed(4)}`;

type Props = { year: SchoolYearView; onSaved: (text: string) => Promise<void>; onError: (text: string) => void };

export function SchoolYearEditor({ year, onSaved, onError }: Props) {
  const [form, setForm] = useState<{ startsOn: string; endsOn: string } | null>(null);
  const [preview, setPreview] = useState<DatesPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated();
  const latest = useRef(form); // 응답을 받을 때의 입력값

  useLeaveGuard(form && (form.startsOn !== year.startsOn || form.endsOn !== year.endsOn) ? LEAVE_MESSAGE : null);

  const change = (next: { startsOn: string; endsOn: string } | null) => {
    latest.current = next;
    setForm(next);
    setPreview(null);
  };

  const send = async <T,>(mode: "preview" | "apply") => {
    setBusy(true);
    const result = await patchJson<T>(`/api/admin/school-years/${year.id}?mode=${mode}`, form);
    if (!result.ok) onError(result.message ?? "학년도 날짜를 바꾸지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
    return result;
  };

  const showEffect = async (event: React.FormEvent) => {
    event.preventDefault();
    setPreview(null);
    const sent = form;
    const result = await send<{ preview: DatesPreview }>("preview");
    if (result.ok && latest.current === sent) setPreview(result.data.preview);
  };

  const save = async () => {
    if (!(await send("apply")).ok) return;
    change(null);
    await onSaved(`${year.year}학년도의 날짜를 고쳤습니다.`);
  };

  return (
    <div className="mt-2">
      <button type="button" disabled={!hydrated || year.readOnly || busy} aria-expanded={form !== null} onClick={() => change(form ? null : { startsOn: year.startsOn, endsOn: year.endsOn })} className={BTN} aria-label={`${year.year}학년도 날짜 고치기`}>
        날짜 고치기
      </button>
      {form && (
        <form onSubmit={showEffect} aria-label={`${year.year}학년도 날짜 고치기`} className="mt-3 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className={LABEL}>시작일</span>
            <input type="date" required disabled={busy} value={form.startsOn} onChange={(e) => change({ ...form, startsOn: e.target.value })} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>종료일</span>
            <input type="date" required disabled={busy} value={form.endsOn} onChange={(e) => change({ ...form, endsOn: e.target.value })} className={INPUT} />
          </label>
          <button type="submit" disabled={busy} className={BTN}>
            영향 보기
          </button>
          <button type="button" disabled={busy || !preview} onClick={() => void save()} className={BTN_PRIMARY}>
            날짜 저장
          </button>
          {preview && (
            <div role="status" data-testid="dates-preview" className="w-full rounded border border-line bg-accent-soft p-3">
              <p>지금: {effectText(preview.before)}</p>
              <p>저장하면: {effectText(preview.after)}</p>
              {preview.after.todayCapUsd === 0 && <p>저장하면 오늘 AI 질문이 막힙니다.</p>}
              <p className="text-cell text-fg-muted">AI 월 예산과 학생당 하루 질문 횟수는 바뀌지 않습니다.</p>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
