"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { withJosa } from "@/lib/josa";
import { deleteRequest, postJson, putJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { AccessTab } from "@/modules/access";
import type { ClockWindow, TeacherAccess } from "@/modules/access/settings";
import { overlapping, windowErrors } from "@/modules/access/window-rules";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, SELECT } from "./ui";
import { WeekTimeline, WEEKDAYS } from "./week-timeline";
import type { CourseHeader } from "./students-panel";

// 강좌 시간표 화면(이슈 145, ADR 0024 6절): 탭별 요일·시간대, 날짜 예외, "지금 열기". 기존 admin/courses/:courseId/access API만 부른다.
// 열림·닫힘 판정은 서버(access 모듈)가 한다. 여기 보이는 "지금 열림"·다음 경계는 서버 응답 그대로다. 시간표가 없는 탭은 항상 열린다.
// 읽기 전용 학년도는 쓰기를 막고, 서버도 409 read_only로 답한다(그 문구를 그대로 보인다). 저장하지 않은 시간표 변경은 이탈 경고를 건다.

const TAB_LABEL: Record<AccessTab, string> = { materials: "수업자료", problems: "연습문제", portfolio: "포트폴리오", assessment: "수행평가", ai: "AI 질문" };
// 서버의 ACCESS_TABS와 같은 순서(그 모듈은 DB를 읽어 화면 번들에 넣지 못한다). 키가 AccessTab 전부여야 TAB_LABEL이 컴파일된다.
const ACCESS_TABS = Object.keys(TAB_LABEL) as AccessTab[];
const TAB_HINT: Record<AccessTab, string> = {
  materials: "자료 읽기는 시간 밖에도 허용됩니다. 학생 화면의 안내에만 쓰입니다.",
  problems: "문항 읽기는 시간 밖에도 허용됩니다. 학생 화면의 안내에만 쓰입니다.",
  portfolio: "시간 밖에는 쓰기만 막힙니다(읽기는 가능).",
  assessment: "시간 밖에는 쓰기와 읽기가 모두 막힙니다(과제가 미리 보이지 않게).",
  ai: "시간 밖에는 AI 질문이 막힙니다(기록 읽기는 가능).",
};
const MANUAL_MINUTES = [10, 30, 45, 60, 90, 120];
const LEAVE_MESSAGE = "저장하지 않은 시간표 변경이 있습니다. 떠날까요?";

type Drafts = Record<AccessTab, ClockWindow[]>;

const sameWindows = (a: ClockWindow[], b: ClockWindow[]) => JSON.stringify(a) === JSON.stringify(b);
const labelOfWindows = (windows: ClockWindow[]) => (windows.length === 0 ? "시간표 없음(항상 열림)" : `${windows.length}개 구간`);

export function AccessPanel({ course, initial }: { course: CourseHeader; initial: TeacherAccess }) {
  const [access, setAccess] = useState(initial);
  const [drafts, setDrafts] = useState<Drafts>(initial.windows);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated();
  const [manualMinutes, setManualMinutes] = useState<Record<AccessTab, string>>(() => Object.fromEntries(ACCESS_TABS.map((t) => [t, "60"])) as Record<AccessTab, string>);
  const [override, setOverride] = useState<{ tab: AccessTab; date: string; mode: "open" | "closed" }>({ tab: "assessment", date: "", mode: "closed" });

  const base = `/api/admin/courses/${course.id}/access`;
  const readOnly = course.readOnly;
  const locked = readOnly || busy || !hydrated;
  const dirtyTabs = ACCESS_TABS.filter((tab) => !sameWindows(drafts[tab], access.windows[tab]));
  useLeaveGuard(dirtyTabs.length > 0 ? LEAVE_MESSAGE : null);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  /** 서버가 돌려준 새 상태로 바꾸되, 저장하지 않은 다른 탭의 변경(drafts)은 지우지 않는다. */
  const run = async (action: () => Promise<{ ok: true; data: TeacherAccess } | { ok: false; message: string | null }>, done: string, saved?: AccessTab) => {
    setBusy(true);
    const result = await action();
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "저장하지 못했습니다. 다시 시도해 주세요.");
    setAccess(result.data);
    if (saved) setDrafts((d) => ({ ...d, [saved]: result.data.windows[saved] }));
    ok(done);
  };

  const editWindow = (tab: AccessTab, index: number, change: Partial<ClockWindow>) =>
    setDrafts((d) => ({ ...d, [tab]: d[tab].map((w, i) => (i === index ? { ...w, ...change } : w)) }));
  const addWindow = (tab: AccessTab) => setDrafts((d) => ({ ...d, [tab]: [...d[tab], { weekday: 1, start: "09:00", end: "10:00" }] }));
  const removeWindow = (tab: AccessTab, index: number) => setDrafts((d) => ({ ...d, [tab]: d[tab].filter((_, i) => i !== index) }));

  const saveWindows = (tab: AccessTab) =>
    run(() => putJson<TeacherAccess>(`${base}/windows/${tab}`, { windows: drafts[tab] }), `${TAB_LABEL[tab]} 시간표를 저장했습니다.`, tab);
  const openNow = (tab: AccessTab) =>
    run(() => postJson<TeacherAccess>(`${base}/manual-open`, { tab, minutes: Number(manualMinutes[tab]) }), `${withJosa(TAB_LABEL[tab], "을/를")} ${manualMinutes[tab]}분 동안 열었습니다.`);
  const endManual = (tab: AccessTab) => run(() => deleteRequest<TeacherAccess>(`${base}/manual-open?tab=${tab}`), `${TAB_LABEL[tab]}의 수동 열기를 끝냈습니다.`);
  const addOverride = (event: React.FormEvent) => {
    event.preventDefault();
    if (override.date === "") return fail("날짜를 고르세요.");
    void run(() => postJson<TeacherAccess>(`${base}/overrides`, override), `${override.date} ${withJosa(TAB_LABEL[override.tab], "을/를")} ${override.mode === "open" ? "하루 종일 열림" : "하루 종일 닫힘"}으로 정했습니다.`);
  };
  const clearOverride = (tab: AccessTab, date: string) => run(() => deleteRequest<TeacherAccess>(`${base}/overrides?tab=${tab}&date=${date}`), `${date} ${TAB_LABEL[tab]}의 날짜 예외를 지웠습니다.`);

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{courseLabel(course)} 시간표</h1>
      <p className="mt-1 text-fg-muted">
        {course.year}학년도 · 시간은 한국 시각 기준입니다. 시간표가 없는 탭은 항상 열려 있습니다.
      </p>
      <p className="mt-1 text-fg-muted">수행평가가 시간표·날짜 예외·지금 열기로 열린 동안에는 이 강좌 학생의 AI 질문이 막힙니다(설정 없이 항상 열린 상태는 제외).</p>
      {readOnly && (
        <p role="status" data-testid="read-only-notice" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 시간표를 바꿀 수 없습니다.
        </p>
      )}
      <PanelMessage message={message} />

      <div className="mt-6 flex flex-col gap-4">
        {ACCESS_TABS.map((tab) => {
          const status = access.tabs[tab];
          const manual = access.manualOpens.find((m) => m.tab === tab);
          const dirty = dirtyTabs.includes(tab);
          const next = status.open ? status.closesAt : status.opensAt;
          const errors = windowErrors(drafts[tab]);
          return (
            <section key={tab} aria-labelledby={`tab-${tab}`} data-testid={`tab-${tab}`} className={CARD}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 id={`tab-${tab}`} className="text-xl font-semibold">
                  {TAB_LABEL[tab]}
                </h2>
                <p data-testid={`status-${tab}`} data-open={status.open} className={status.open ? "text-success" : "text-warning"}>
                  지금 {status.open ? "열림" : "닫힘"}
                  {next && <span className="text-fg-muted"> · {status.open ? "닫히는" : "열리는"} 시각 {formatSeoulDateTime(next)}</span>}
                </p>
              </div>
              <p className={`mt-1 ${LABEL}`}>
                {TAB_HINT[tab]} 현재 저장된 시간표: {labelOfWindows(access.windows[tab])}
              </p>

              <ul className="mt-3 flex flex-col gap-2" aria-label={`${TAB_LABEL[tab]} 시간대`}>
                {drafts[tab].map((w, index) => (
                  <li key={index} className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={`${TAB_LABEL[tab]} ${index + 1}번째 구간 요일`}
                      value={w.weekday}
                      disabled={locked}
                      onChange={(e) => editWindow(tab, index, { weekday: Number(e.target.value) })}
                      className={SELECT}
                    >
                      {WEEKDAYS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="time"
                      aria-label={`${TAB_LABEL[tab]} ${index + 1}번째 구간 시작`}
                      value={w.start}
                      disabled={locked}
                      onChange={(e) => editWindow(tab, index, { start: e.target.value })}
                      className={INPUT}
                    />
                    <span aria-hidden>~</span>
                    <input
                      type="time"
                      aria-label={`${TAB_LABEL[tab]} ${index + 1}번째 구간 끝`}
                      value={w.end}
                      disabled={locked}
                      onChange={(e) => editWindow(tab, index, { end: e.target.value })}
                      className={INPUT}
                    />
                    <button type="button" disabled={locked} onClick={() => removeWindow(tab, index)} aria-label={`${TAB_LABEL[tab]} ${index + 1}번째 구간 삭제`} className={BTN}>
                      <Trash2 aria-hidden className="size-4" />
                      삭제
                    </button>
                  </li>
                ))}
              </ul>
              {drafts[tab].length === 0 && <p className="mt-3 text-fg-muted">구간이 없습니다. 저장하면 이 탭은 항상 열립니다.</p>}
              {errors.length > 0 && (
                <ul data-testid={`window-errors-${tab}`} aria-live="polite" className="mt-2 text-danger">
                  {errors.map((error) => (
                    <li key={error}>{error}</li>
                  ))}
                </ul>
              )}
              {overlapping(drafts[tab]) && <p className="mt-2 text-warning">같은 요일에 겹치는 구간이 있습니다. 저장하면 합친 시간 동안 열립니다.</p>}
              <WeekTimeline label={TAB_LABEL[tab]} windows={drafts[tab]} disabled={locked} onChange={(windows) => setDrafts((d) => ({ ...d, [tab]: windows }))} />

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" disabled={locked} onClick={() => addWindow(tab)} aria-label={`${TAB_LABEL[tab]} 구간 추가`} className={BTN}>
                  <Plus aria-hidden className="size-4" />
                  구간 추가
                </button>
                <button type="button" disabled={locked || !dirty} onClick={() => void saveWindows(tab)} aria-label={`${TAB_LABEL[tab]} 시간표 저장`} className={BTN_PRIMARY}>
                  저장
                </button>
                {dirty && <span className="text-warning">저장하지 않은 변경이 있습니다.</span>}
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <label className="flex items-center gap-2">
                  <span className={LABEL}>지금부터</span>
                  <select aria-label={`${TAB_LABEL[tab]} 열어 둘 시간`} value={manualMinutes[tab]} disabled={locked} onChange={(e) => setManualMinutes((m) => ({ ...m, [tab]: e.target.value }))} className={SELECT}>
                    {MANUAL_MINUTES.map((m) => (
                      <option key={m} value={m}>
                        {m}분
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" disabled={locked} onClick={() => void openNow(tab)} aria-label={`${TAB_LABEL[tab]} 지금 열기`} className={BTN}>
                  지금 열기
                </button>
                {manual && (
                  <>
                    <span data-testid={`manual-${tab}`} className="text-success">
                      수동 열기 중 · {formatSeoulDateTime(manual.untilAt)}까지
                    </span>
                    <button type="button" disabled={locked} onClick={() => void endManual(tab)} aria-label={`${TAB_LABEL[tab]} 수동 열기 끝내기`} className={BTN}>
                      끝내기
                    </button>
                  </>
                )}
              </div>
            </section>
          );
        })}

        <section aria-labelledby="override-heading" className={CARD}>
          <h2 id="override-heading" className="text-xl font-semibold">
            날짜 예외
          </h2>
          <p className={`mt-1 ${LABEL}`}>그 날짜 하루 전체를 시간표와 상관없이 열거나 닫습니다(시험일·행사일 등). 수동 열기가 있으면 그것이 먼저입니다.</p>
          <form onSubmit={addOverride} className="mt-3 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className={LABEL}>탭</span>
              <select value={override.tab} disabled={locked} onChange={(e) => setOverride((o) => ({ ...o, tab: e.target.value as AccessTab }))} className={SELECT}>
                {ACCESS_TABS.map((tab) => (
                  <option key={tab} value={tab}>
                    {TAB_LABEL[tab]}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>날짜</span>
              <input type="date" value={override.date} disabled={locked} onChange={(e) => setOverride((o) => ({ ...o, date: e.target.value }))} className={INPUT} />
            </label>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>그날</span>
              <select value={override.mode} disabled={locked} onChange={(e) => setOverride((o) => ({ ...o, mode: e.target.value as "open" | "closed" }))} className={SELECT}>
                <option value="closed">하루 종일 닫음</option>
                <option value="open">하루 종일 엶</option>
              </select>
            </label>
            <button type="submit" disabled={locked} className={BTN_PRIMARY}>
              예외 추가
            </button>
          </form>
          {access.overrides.length === 0 ? (
            <p className="mt-3 text-fg-muted">오늘 이후의 날짜 예외가 없습니다.</p>
          ) : (
            <ul className="mt-3 flex flex-col gap-2" aria-label="날짜 예외 목록">
              {access.overrides.map((o) => (
                <li key={`${o.tab}/${o.date}`} data-testid="override-item" className="flex flex-wrap items-center gap-2">
                  <span>
                    {o.date} · {TAB_LABEL[o.tab]} · {o.mode === "open" ? "하루 종일 엶" : "하루 종일 닫음"}
                  </span>
                  <button type="button" disabled={locked} onClick={() => void clearOverride(o.tab, o.date)} aria-label={`${o.date} ${TAB_LABEL[o.tab]} 날짜 예외 삭제`} className={BTN}>
                    <Trash2 aria-hidden className="size-4" />
                    삭제
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
