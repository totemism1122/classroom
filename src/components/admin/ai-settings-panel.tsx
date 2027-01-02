"use client";

import { useEffect, useRef, useState } from "react";
import { SteadyTextarea } from "@/components/steady-textarea";
import { putJson } from "@/lib/api-client";
import { courseLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { CourseAiSettings } from "@/modules/ai/admin";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { AiCourseTabs } from "./ai-course-tabs";
import { BTN_PRIMARY, CARD, LABEL } from "./ui";

// 강좌 AI 설정(이슈 151, ADR 0024): 켜기와 교사 추가 지침만 바꾼다. 학생 일일 한도는 학교 설정(ADR 0039)이라 읽기 전용으로만 보인다.
// 추가 지침은 고정 지침 뒤에 "교사 추가 지침"으로만 붙고 고정 지침을 바꾸지 못한다(서버 prompt.ts). 저장하지 않은 변경은 이동 전에 묻는다.

type Props = {
  course: { id: string; subject: string; grade: number; classNo: number; year: number; readOnly: boolean };
  initial: CourseAiSettings;
};

const LEAVE_MESSAGE = "저장하지 않은 AI 설정이 있습니다. 이동하면 사라집니다. 이동할까요?";

export function AiSettingsPanel({ course, initial }: Props) {
  const [saved, setSaved] = useState(initial);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [extraPrompt, setExtraPrompt] = useState(initial.extraPrompt);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const hydrated = useHydrated();
  const latest = useRef({ enabled, extraPrompt }); // 저장 응답이 올 때의 입력값
  useEffect(() => {
    latest.current = { enabled, extraPrompt };
  }, [enabled, extraPrompt]);

  const length = [...extraPrompt.trim()].length;
  const tooLong = length > saved.extraPromptMax;
  const dirty = enabled !== saved.enabled || extraPrompt.trim() !== saved.extraPrompt;
  useLeaveGuard(dirty ? LEAVE_MESSAGE : null);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await putJson<CourseAiSettings>(`/api/admin/courses/${course.id}/ai/settings`, { enabled, extraPrompt });
    if (result.ok) {
      setSaved(result.data);
      // 저장하는 사이 더 고친 것은 덮지 않는다(이슈 246).
      setEnabled((current) => (current === enabled ? result.data.enabled : current));
      setExtraPrompt((current) => (current === extraPrompt ? result.data.extraPrompt : current));
      const edited = latest.current.enabled !== enabled || latest.current.extraPrompt !== extraPrompt;
      setMessage({ kind: "ok", text: `AI 설정을 저장했습니다.${edited ? " 저장하는 동안 고친 내용은 아직 저장하지 않았습니다." : ""}` });
    } else setMessage({ kind: "error", text: result.message ?? "AI 설정을 저장하지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const locked = course.readOnly || !hydrated;

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{courseLabel(course)} AI</h1>
      <p className="mt-1 text-fg-muted">{course.year}학년도 · 학생이 문항 옆에서 AI에게 질문할 수 있게 하고 안내 지침을 더합니다.</p>
      <p className="mt-1 text-fg-muted">수행평가가 시간표·날짜 예외·지금 열기로 열린 동안에는 AI를 켠 강좌에서도 학생의 AI 질문이 막힙니다.</p>
      <AiCourseTabs courseId={course.id} current="settings" />

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 설정을 볼 수만 있고 고칠 수 없습니다.
        </p>
      )}
      {!saved.schoolEnabled && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3" data-testid="school-ai-off">
          학교 전체 AI가 꺼져 있어(관리 교사가 껐거나 이번 달 예산이 소진됨) 이 강좌를 켜도 학생이 질문할 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <form onSubmit={save} className={`${CARD} mt-4 flex flex-col gap-4`} aria-label="AI 설정">
        <label className="flex min-h-touch items-center gap-3">
          <input type="checkbox" role="switch" checked={enabled} disabled={locked} onChange={(e) => setEnabled(e.target.checked)} className="size-6" />
          <span className="font-semibold">이 강좌에서 AI 질문 켜기</span>
        </label>

        <div className="flex flex-col gap-1">
          <label htmlFor="ai-extra-prompt" className={LABEL}>
            교사 추가 지침
          </label>
          <SteadyTextarea
            id="ai-extra-prompt"
            rows={8}
            value={extraPrompt}
            disabled={locked}
            onChange={setExtraPrompt}
            aria-describedby="ai-extra-help ai-extra-count"
            className="w-full rounded border border-line-strong bg-bg px-3 py-2 disabled:bg-bg-subtle disabled:text-fg-muted"
          />
          <p id="ai-extra-help" className="text-cell text-fg-muted">
            예: &quot;존댓말로 답한다&quot;, &quot;이번 단원에서는 공식을 직접 알려 주지 않는다&quot;. 이 지침은 기본 규칙(정답을 알려 주지 않기, 다음 한 걸음만 안내하기, 과목과 관계없는 요청 거절하기) 뒤에 덧붙을 뿐이라 기본 규칙을 바꾸거나 없앨 수 없습니다.
          </p>
          <p id="ai-extra-count" className={`text-cell ${tooLong ? "text-danger" : "text-fg-muted"}`} aria-live="polite">
            {length} / {saved.extraPromptMax}자{tooLong ? " — 너무 깁니다" : ""}
          </p>
        </div>

        <dl className="rounded border border-line bg-bg-subtle p-3">
          <dt className={LABEL}>학생 일일 질문 한도</dt>
          <dd data-testid="student-daily-limit">학교 설정({saved.studentDailyLimit}회) · 이 화면에서 바꿀 수 없습니다.</dd>
        </dl>

        <div>
          <button type="submit" disabled={locked || busy || !dirty || tooLong} className={BTN_PRIMARY}>
            저장
          </button>
        </div>
      </form>
    </>
  );
}
