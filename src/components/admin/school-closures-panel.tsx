"use client";

import { useEffect, useRef, useState } from "react";
import { SteadyInput } from "@/components/steady-input";
import { deleteRequest, getJson, postJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import type { SchoolYearView } from "@/modules/courses/school-years";
import type { ClosureView } from "@/modules/courses/school-closures";
import { ConfirmDialog } from "./confirm-dialog";
import { BTN, BTN_PRIMARY, INPUT, LABEL, TD, TH } from "./ui";

// 학년도의 휴업일(방학·공휴일·재량휴업일) 관리(이슈 151, ADR 0024 4절, owner 전용 — 호출하는 화면이 isOwner일 때만 그린다).
// 휴업일은 남은 수업일(AI 일일 상한의 분모)에서 빠진다. 기간이 겹쳐도 합집합이다. 읽기 전용 학년도는 목록만 본다.

const LEAVE_MESSAGE = "저장하지 않은 휴업일 입력이 있습니다. 이동하면 사라집니다. 이동할까요?";
const EMPTY = { title: "", startsOn: "", endsOn: "" };

export function SchoolClosuresPanel({ year }: { year: SchoolYearView }) {
  const [open, setOpen] = useState(false);
  const [closures, setClosures] = useState<ClosureView[] | null>(null);
  const [form, setForm] = useState(EMPTY);
  const latest = useRef(form); // 더하기 응답이 올 때의 입력값
  useEffect(() => {
    latest.current = form;
  }, [form]);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<ClosureView | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const hydrated = useHydrated();
  const base = `/api/admin/school-years/${year.id}/closures`;

  useLeaveGuard(form.title !== "" || form.startsOn !== "" || form.endsOn !== "" ? LEAVE_MESSAGE : null);

  const load = async () => {
    const result = await getJson<{ closures: ClosureView[] }>(base);
    if (result.ok) setClosures(result.data.closures);
    else setMessage({ kind: "error", text: result.message ?? "휴업일을 불러오지 못했습니다. 다시 시도해 주세요." });
  };

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && closures === null) {
      setBusy(true);
      await load();
      setBusy(false);
    }
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await postJson(base, form);
    if (result.ok) {
      const edited = latest.current !== form; // 더하는 사이 고친 입력은 남기고 알린다(이슈 246)
      if (!edited) setForm(EMPTY);
      await load();
      setMessage({ kind: "ok", text: `휴업일을 더했습니다.${edited ? " 더하는 동안 고친 내용은 아직 더하지 않았습니다." : ""}` });
    } else setMessage({ kind: "error", text: result.message ?? "휴업일을 더하지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const remove = async (closure: ClosureView) => {
    setBusy(true);
    const result = await deleteRequest(`${base}/${closure.id}`);
    setDeleting(null);
    if (result.ok) {
      await load();
      setMessage({ kind: "ok", text: `휴업일 ${closure.title} 항목을 지웠습니다.` });
    } else setMessage({ kind: "error", text: result.message ?? "휴업일을 지우지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  return (
    <div className="mt-3" data-testid={`closures-${year.year}`}>
      <button type="button" disabled={!hydrated} onClick={() => void toggle()} aria-expanded={open} aria-controls={`closures-body-${year.id}`} className={BTN}>
        {open ? "휴업일 닫기" : "휴업일 관리"}
      </button>
      {open && (
        <div id={`closures-body-${year.id}`} className="mt-3">
          <p className="text-cell text-fg-muted">방학·공휴일·재량휴업일을 기간으로 넣으면 그 날은 AI 일일 상한을 나누는 남은 수업일에서 빠집니다. 토·일은 늘 쉬는 날입니다.</p>
          {/* 문구가 없을 때도 라이브 영역으로 남아 스크린리더가 새 문구를 읽는다. */}
          <p role={message?.kind === "error" ? "alert" : "status"} data-testid="closures-message" className={message ? `mt-2 rounded border p-3 ${message.kind === "error" ? "border-danger text-danger" : "border-line bg-accent-soft"}` : "sr-only"}>
            {message?.text}
          </p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-cell">
              <caption className="sr-only">{year.year}학년도 휴업일</caption>
              <thead>
                <tr>
                  <th scope="col" className={TH}>이름</th>
                  <th scope="col" className={TH}>기간</th>
                  <th scope="col" className={TH}>작업</th>
                </tr>
              </thead>
              <tbody>
                {closures === null && (
                  <tr>
                    <td colSpan={3} className={`${TD} text-fg-muted`}>
                      불러오는 중…
                    </td>
                  </tr>
                )}
                {closures?.length === 0 && (
                  <tr>
                    <td colSpan={3} className={`${TD} text-fg-muted`}>
                      등록한 휴업일이 없습니다.
                    </td>
                  </tr>
                )}
                {closures?.map((closure) => (
                  <tr key={closure.id} data-testid="closure-row">
                    <td className={`${TD} font-semibold`}>{closure.title}</td>
                    <td className={TD}>{closure.startsOn === closure.endsOn ? closure.startsOn : `${closure.startsOn} ~ ${closure.endsOn}`}</td>
                    <td className={TD}>
                      <button type="button" disabled={busy || year.readOnly || !hydrated} onClick={() => setDeleting(closure)} className={BTN} aria-label={`휴업일 ${closure.title} 지우기`}>
                        지우기
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {year.readOnly ? (
            <p role="status" className="mt-3 rounded border border-warning bg-bg-subtle p-3">
              읽기 전용 학년도라 휴업일을 더하거나 지울 수 없습니다.
            </p>
          ) : (
            <form onSubmit={add} aria-label={`${year.year}학년도 휴업일 더하기`} className="mt-3 flex flex-wrap items-end gap-3">
              <fieldset disabled={!hydrated} className="contents">
                <label className="flex flex-col gap-1">
                  <span className={LABEL}>이름</span>
                  <SteadyInput value={form.title} required maxLength={60} onChange={(title) => setForm({ ...form, title })} className={`${INPUT} w-48`} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={LABEL}>시작일</span>
                  <input type="date" required min={year.startsOn} max={year.endsOn} value={form.startsOn} onChange={(e) => setForm({ ...form, startsOn: e.target.value })} className={INPUT} />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={LABEL}>종료일</span>
                  <input type="date" required min={form.startsOn || year.startsOn} max={year.endsOn} value={form.endsOn} onChange={(e) => setForm({ ...form, endsOn: e.target.value })} className={INPUT} />
                </label>
                <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                  휴업일 더하기
                </button>
              </fieldset>
            </form>
          )}

          <ConfirmDialog
            open={deleting !== null}
            title={deleting ? `휴업일 ${deleting.title} 항목을 지울까요?` : ""}
            confirmLabel="지우기"
            danger
            pending={busy}
            onConfirm={() => deleting && void remove(deleting)}
            onCancel={() => setDeleting(null)}
          >
            <p>이 기간이 다시 수업일로 계산되어 AI 일일 상한이 바뀝니다.</p>
          </ConfirmDialog>
        </div>
      )}
    </div>
  );
}
