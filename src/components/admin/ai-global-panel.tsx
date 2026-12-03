"use client";

import { useState } from "react";
import { getJson, putJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import type { GlobalAi } from "@/modules/ai/admin";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, CARD, LABEL } from "./ui";

// 학교 전체 AI(이슈 151, ADR 0024 3·6절, owner 전용): owner 스위치와 이번 달 예산 상태.
// "owner가 끔"과 "예산 소진으로 다음 달 1일에 재개"는 별개 상태라 따로 보인다. 월 예산·학생 한도·모델은 환경변수라 이 화면에서 바꿀 수 없다.

const usd = (value: number, digits: number) => `$${value.toFixed(digits)}`;

/** "2094-12-01"이 속한 달의 다음 달 1일을 "2095년 1월 1일"로 */
function nextMonthFirst(monthFirst: string): string {
  const [year, month] = monthFirst.split("-").map(Number);
  return month === 12 ? `${year + 1}년 1월 1일` : `${year}년 ${month + 1}월 1일`;
}

export function AiGlobalPanel({ initial }: { initial: GlobalAi }) {
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const hydrated = useHydrated();
  const { budget } = state;

  const apply = async (enabled: boolean) => {
    setBusy(true);
    const result = await putJson<GlobalAi>("/api/admin/ai/global", { enabled });
    setConfirmOff(false);
    if (result.ok) {
      setState(result.data);
      setMessage({ kind: "ok", text: enabled ? "학교 전체 AI를 켰습니다." : "학교 전체 AI를 껐습니다." });
    } else setMessage({ kind: "error", text: result.message ?? "AI 설정을 바꾸지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const refresh = async () => {
    setBusy(true);
    const result = await getJson<GlobalAi>("/api/admin/ai/global");
    if (result.ok) {
      setState(result.data);
      setMessage({ kind: "ok", text: "최신 값을 불러왔습니다." });
    } else setMessage({ kind: "error", text: result.message ?? "값을 불러오지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const percent = budget.budgetUsd > 0 ? Math.round((budget.monthSpentUsd / budget.budgetUsd) * 100) : 0;

  return (
    <>
      <h1 className="text-2xl font-semibold">학교 전체 AI</h1>
      <p className="mt-1 text-fg-muted">학생 AI 질문을 학교 전체에서 켜거나 끄고, 이번 달 사용액을 봅니다. 월 예산·학생 일일 한도는 서버 설정이라 여기서 바꿀 수 없습니다.</p>

      <PanelMessage message={message} />

      <section aria-labelledby="ai-switch-heading" className={`${CARD} mt-4`}>
        <h2 id="ai-switch-heading" className="text-xl font-semibold">
          스위치
        </h2>
        <label className="mt-2 flex min-h-touch items-center gap-3">
          <input
            type="checkbox"
            role="switch"
            checked={state.enabled}
            disabled={busy || !hydrated}
            onChange={(e) => (e.target.checked ? void apply(true) : setConfirmOff(true))}
            className="size-6"
          />
          <span className="font-semibold">학교 전체 AI 켜기</span>
        </label>
        <ul className="mt-2 flex flex-col gap-1" data-testid="ai-global-status">
          <li data-testid="status-owner">관리 교사 스위치: {state.enabled ? "켜짐" : "꺼짐 (관리 교사가 끔)"}</li>
          <li data-testid="status-budget" className={state.stoppedByBudget ? "text-danger" : undefined}>
            예산 소진 차단: {state.stoppedByBudget && budget.budgetStoppedMonth ? `이번 달 차단 중 — 예산 소진으로 ${nextMonthFirst(budget.budgetStoppedMonth)}에 자동으로 다시 열립니다.` : "없음"}
          </li>
          <li data-testid="status-active" className="font-semibold">
            지금 학생 질문: {state.active ? "가능(강좌별 설정이 켜진 곳)" : "불가"}
          </li>
        </ul>
        {state.stoppedByBudget && state.enabled && <p className="mt-2 text-cell text-fg-muted">스위치를 켜도 이번 달 예산 차단은 풀리지 않습니다.</p>}
      </section>

      <section aria-labelledby="ai-budget-heading" className={`${CARD} mt-6`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="ai-budget-heading" className="text-xl font-semibold">
            이번 달 예산 ({budget.month.slice(0, 7)})
          </h2>
          <button type="button" disabled={busy || !hydrated} onClick={() => void refresh()} className={BTN}>
            새로 고침
          </button>
        </div>
        <dl className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div>
            <dt className={LABEL}>이번 달 사용액</dt>
            <dd data-testid="month-spent">
              {usd(budget.monthSpentUsd, 2)} / 월 예산 {usd(budget.budgetUsd, 2)} ({percent}%)
            </dd>
          </div>
          <div>
            <dt className={LABEL}>이번 달 남은 수업일</dt>
            <dd data-testid="remaining-days">{budget.remainingSchoolDays}일</dd>
          </div>
          <div>
            <dt className={LABEL}>오늘 전체 상한</dt>
            <dd data-testid="today-cap">{usd(budget.todayCapUsd, 4)}</dd>
          </div>
          <div>
            <dt className={LABEL}>오늘 사용액</dt>
            <dd data-testid="today-spent">
              {usd(budget.todaySpentUsd, 4)} ({budget.todayRequestCount}회)
            </dd>
          </div>
          <div>
            <dt className={LABEL}>학생 일일 질문 한도</dt>
            <dd>학교 설정({state.studentDailyLimit}회)</dd>
          </div>
        </dl>
        {budget.remainingSchoolDays === 0 && (
          <p className="mt-3 text-cell text-fg-muted">이번 달 남은 수업일이 없어 오늘 상한이 0이라 AI 질문이 막힙니다. 학년도 화면에서 학년도와 휴업일을 확인하세요.</p>
        )}
      </section>

      <ConfirmDialog
        open={confirmOff}
        title="학교 전체 AI를 끌까요?"
        confirmLabel="학교 전체 AI 끄기"
        danger
        pending={busy}
        onConfirm={() => void apply(false)}
        onCancel={() => setConfirmOff(false)}
      >
        <p>모든 강좌의 학생이 AI에게 질문할 수 없게 됩니다. 이미 진행 중인 답변은 끝까지 기록됩니다. 다시 켜면 강좌별 설정이 켜진 곳에서 바로 질문할 수 있습니다.</p>
      </ConfirmDialog>
    </>
  );
}
