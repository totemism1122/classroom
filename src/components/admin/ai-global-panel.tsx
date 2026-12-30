"use client";

import { useState } from "react";
import { getJson, putJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import type { GlobalAi } from "@/modules/ai/admin";
import { maxSettableBudgetUsd, previewLimitChange, reopenHint, resolveAiLimits, type StoredAiLimits } from "@/modules/ai/budget-calc";
import { AI_STUDENT_DAILY_LIMIT_MAX } from "@/modules/ai/constants";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL } from "./ui";

// 학교 전체 AI(이슈 151, ADR 0024 3·6절, owner 전용): owner 스위치와 이번 달 예산 상태.
// "owner가 끔"과 "예산 소진으로 다음 달 1일에 재개"는 별개 상태라 따로 보인다. 학생 한도·월 예산은 여기서 바꾼다(ADR 0039). 모델은 코드 상수다.

const usd = (value: number, digits: number) => `$${value.toFixed(digits)}`;

/** "2094-12-01"이 속한 달의 다음 달 1일을 "2095년 1월 1일"로 */
function nextMonthFirst(monthFirst: string): string {
  const [year, month] = monthFirst.split("-").map(Number);
  return month === 12 ? `${year + 1}년 1월 1일` : `${year}년 ${month + 1}월 1일`;
}

/** 입력 칸의 글자를 저장값으로: 빈 칸은 서버 기본값(null), 범위 밖이면 undefined. */
function parseLimit(text: string, max: number, current: number | null): number | null | undefined {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 1 && (value <= max || value === current) ? value : undefined;
}

export function AiGlobalPanel({ initial }: { initial: GlobalAi }) {
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  // 고치지 않은 칸(null)은 서버의 저장값을 보인다.
  const [draft, setDraft] = useState<{ budget: string | null; daily: string | null }>({ budget: null, daily: null });
  const [confirming, setConfirming] = useState<StoredAiLimits | null>(null);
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
      setDraft({ budget: null, daily: null });
      setMessage({ kind: "ok", text: "최신 값을 불러왔습니다." });
    } else setMessage({ kind: "error", text: result.message ?? "값을 불러오지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const { stored, server } = state.limits;
  const maxBudget = maxSettableBudgetUsd(server);
  const budgetText = draft.budget ?? String(stored.monthlyBudgetUsd ?? "");
  const dailyText = draft.daily ?? String(stored.studentDailyLimit ?? "");
  const nextBudget = parseLimit(budgetText, maxBudget, stored.monthlyBudgetUsd);
  const nextDaily = parseLimit(dailyText, AI_STUDENT_DAILY_LIMIT_MAX, stored.studentDailyLimit);
  const changed = (next: StoredAiLimits) => next.monthlyBudgetUsd !== stored.monthlyBudgetUsd || next.studentDailyLimit !== stored.studentDailyLimit;
  const next = nextBudget !== undefined && nextDaily !== undefined ? { monthlyBudgetUsd: nextBudget, studentDailyLimit: nextDaily } : null;

  // 확인창의 경고는 누른 때의 사용액으로 판단해야 한다(화면을 연 뒤에 늘었을 수 있다). 읽지 못하면 열지 않는다.
  const openConfirm = async (values: StoredAiLimits) => {
    setBusy(true);
    const latest = await getJson<GlobalAi>("/api/admin/ai/global");
    if (!latest.ok) setMessage({ kind: "error", text: "지금 값을 읽지 못해 확인창을 열지 않았습니다. 다시 시도해 주세요." });
    else {
      setState(latest.data);
      const now = latest.data.limits.stored;
      if (now.monthlyBudgetUsd !== stored.monthlyBudgetUsd || now.studentDailyLimit !== stored.studentDailyLimit) {
        setMessage({ kind: "error", text: "그 사이 다른 화면에서 한도를 바꿨습니다. 새 값을 확인하고 다시 저장해 주세요." });
      } else {
        setMessage(null);
        setConfirming(values);
      }
    }
    setBusy(false);
  };

  const saveLimits = async (values: StoredAiLimits) => {
    setBusy(true);
    const result = await putJson<GlobalAi>("/api/admin/ai/limits", { ...values, expected: stored });
    setConfirming(null);
    if (result.ok) {
      setState(result.data);
      setDraft({ budget: null, daily: null });
      setMessage({ kind: "ok", text: "AI 한도를 바꿨습니다." });
    } else {
      // 409: 다른 화면에서 먼저 바꿨다. 새 값을 읽어 보인다(입력한 값은 남긴다).
      if (result.status === 409) {
        const latest = await getJson<GlobalAi>("/api/admin/ai/global");
        if (latest.ok) setState(latest.data);
      }
      setMessage({ kind: "error", text: result.message ?? "한도를 바꾸지 못했습니다. 다시 시도해 주세요." });
    }
    setBusy(false);
  };

  const preview = confirming ? previewLimitChange(confirming, server, budget, state.stoppedByBudget) : null;
  const hint = reopenHint(server, budget);
  // 값이 그대로여도 저장해야 풀리는 차단이 있다(서버 설정을 올린 뒤).
  const reopenable = state.stoppedByBudget && hint === "save";
  const canSave = next !== null && (changed(next) || reopenable);
  const appliedDefaultBudget = resolveAiLimits({ monthlyBudgetUsd: null, studentDailyLimit: null }, server).monthlyBudgetUsd;

  const percent = budget.budgetUsd > 0 ? Math.round((budget.monthSpentUsd / budget.budgetUsd) * 100) : 0;

  return (
    <>
      <h1 className="text-2xl font-semibold">학교 전체 AI</h1>
      <p className="mt-1 text-fg-muted">학생 AI 질문을 학교 전체에서 켜거나 끄고, 한도를 바꾸고, 이번 달 사용액을 봅니다.</p>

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
            예산 소진 차단: {state.stoppedByBudget && budget.budgetStoppedMonth ? `이번 달 차단 중 — 예산 소진으로 ${nextMonthFirst(budget.budgetStoppedMonth)}에 자동으로 다시 열립니다.${hint === "save" ? " 「저장」을 누르면 바로 열립니다." : hint === "raise" ? " 월 예산을 올리면 바로 열립니다." : ""}` : "없음"}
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
        </dl>
        {budget.remainingSchoolDays === 0 && (
          <p className="mt-3 text-cell text-fg-muted">이번 달 남은 수업일이 없어 오늘 상한이 0이라 AI 질문이 막힙니다. 학년도 화면에서 학년도와 휴업일을 확인하세요.</p>
        )}
      </section>

      <section aria-labelledby="ai-limits-heading" className={`${CARD} mt-6`}>
        <h2 id="ai-limits-heading" className="text-xl font-semibold">
          한도
        </h2>
        <p className="mt-1 text-cell text-fg-muted" data-testid="limits-now">
          지금 적용: 학생당 과목마다 하루 {state.studentDailyLimit}회 · 월 예산 {usd(budget.budgetUsd, 2)}. 칸을 비우면 서버 기본값({server.studentDailyLimit}회, {usd(appliedDefaultBudget, 2)})을 씁니다. 하루 전체 상한은 월 예산과 남은 수업일로 정해집니다.
        </p>
        <form
          className="mt-3 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (next && canSave) void openConfirm(next);
          }}
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className={LABEL}>학생당 과목마다 하루 질문 횟수 (1~{AI_STUDENT_DAILY_LIMIT_MAX})</span>
              <input
                type="number"
                inputMode="numeric"
                value={dailyText}
                placeholder={`기본값 ${server.studentDailyLimit}`}
                disabled={busy || !hydrated}
                aria-invalid={nextDaily === undefined}
                onChange={(e) => setDraft((d) => ({ ...d, daily: e.target.value }))}
                className={INPUT}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>월 예산, 달러 (1~{maxBudget})</span>
              <input
                type="number"
                inputMode="numeric"
                value={budgetText}
                placeholder={`기본값 ${appliedDefaultBudget}`}
                disabled={busy || !hydrated}
                aria-invalid={nextBudget === undefined}
                onChange={(e) => setDraft((d) => ({ ...d, budget: e.target.value }))}
                className={INPUT}
              />
            </label>
          </div>
          {next === null && <p className="text-cell text-danger">범위 안의 정수를 넣거나 칸을 비워 주세요.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !hydrated || !canSave} className={BTN_PRIMARY}>
              저장
            </button>
            <button
              type="button"
              disabled={busy || !hydrated || (stored.monthlyBudgetUsd === null && stored.studentDailyLimit === null)}
              onClick={() => void openConfirm({ monthlyBudgetUsd: null, studentDailyLimit: null })}
              className={BTN}
            >
              기본값으로
            </button>
          </div>
        </form>
      </section>

      <ConfirmDialog
        open={confirming !== null}
        title="AI 한도를 바꿀까요?"
        confirmLabel="한도 바꾸기"
        pending={busy}
        onConfirm={() => confirming && void saveLimits(confirming)}
        onCancel={() => setConfirming(null)}
      >
        {preview && (
          <>
            <ul className="flex flex-col gap-1" data-testid="limits-changes">
              <li>
                학생당 과목마다 하루 질문: {state.studentDailyLimit}회 → {preview.after.studentDailyLimit}회
              </li>
              <li>
                월 예산: {usd(budget.budgetUsd, 2)} → {usd(preview.after.monthlyBudgetUsd, 2)}
              </li>
              {preview.budgetChanges && (
                <li>
                  오늘 전체 상한: {usd(budget.todayCapUsd, 4)} → {usd(preview.todayCapUsd, 4)}
                </li>
              )}
            </ul>
            <p>바로 적용됩니다.</p>
            {preview.blocksMonth && <p className="text-danger">이번 달 학생 질문이 바로 막힙니다.</p>}
            {preview.blocksToday && <p className="text-danger">오늘 학생 질문이 바로 막힙니다.</p>}
            {preview.stillBlockedToday ? (
              <p className="text-danger">이번 달 차단은 풀리지만 오늘은 계속 막힙니다.</p>
            ) : (
              preview.reopens && <p>이번 달 예산 차단이 풀립니다.</p>
            )}
          </>
        )}
      </ConfirmDialog>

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
