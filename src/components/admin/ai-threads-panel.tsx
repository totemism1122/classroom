"use client";

import { useState } from "react";
import { getJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime, studentLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { ThreadDetail, ThreadPage, ThreadSummary } from "@/modules/ai/admin";
import { isUnanswered, UNANSWERED_LABEL } from "@/modules/ai/constants";
import { AiCourseTabs } from "./ai-course-tabs";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, CARD, TD, TH } from "./ui";
import { MathText } from "@/components/ai/math-text";

// 내 강좌 학생의 AI 질문 기록(이슈 151, ADR 0024 6절): 읽기 전용. 서버가 내 강좌(`course: { teacherId }`)의 기록만 준다(owner도 남의 강좌는 403).
// 학생 이름·번호는 이 화면(교사 전용)에만 보이고 AI에게는 보내지 않는다. 비용·토큰은 내려오지 않는다.

type Props = { course: { id: string; subject: string; grade: number; classNo: number; year: number }; initial: ThreadPage };

export function AiThreadsPanel({ course, initial }: Props) {
  const [items, setItems] = useState<ThreadSummary[]>(initial.items);
  const [nextCursor, setNextCursor] = useState(initial.nextCursor);
  const [open, setOpen] = useState<ThreadDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const hydrated = useHydrated();
  const base = `/api/admin/courses/${course.id}/ai/threads`;

  const more = async () => {
    if (nextCursor === null) return;
    setBusy(true);
    const result = await getJson<ThreadPage>(`${base}?cursor=${encodeURIComponent(nextCursor)}`);
    if (result.ok) {
      setItems((all) => [...all, ...result.data.items]);
      setNextCursor(result.data.nextCursor);
    } else setMessage({ kind: "error", text: result.message ?? "기록을 더 불러오지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  const view = async (id: string) => {
    setBusy(true);
    const result = await getJson<{ thread: ThreadDetail }>(`${base}/${id}`);
    if (result.ok) {
      setOpen(result.data.thread);
      setMessage(null);
    } else setMessage({ kind: "error", text: result.message ?? "대화를 불러오지 못했습니다. 다시 시도해 주세요." });
    setBusy(false);
  };

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{courseLabel(course)} AI 질문 기록</h1>
      <p className="mt-1 text-fg-muted">{course.year}학년도 · 내 강좌 학생이 AI에게 한 질문과 답을 읽을 수 있습니다. 기록은 만든 지 1년 뒤 자동으로 지워집니다.</p>
      <AiCourseTabs courseId={course.id} current="threads" />

      <PanelMessage message={message} />

      <div className="mt-4 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">AI 질문 기록</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>학생</th>
              <th scope="col" className={TH}>시작</th>
              <th scope="col" className={TH}>문항</th>
              <th scope="col" className={TH}>첫 질문</th>
              <th scope="col" className={TH}>메시지</th>
              <th scope="col" className={TH}>보기</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr>
                <td colSpan={6} className={`${TD} text-fg-muted`}>
                  아직 질문 기록이 없습니다.
                </td>
              </tr>
            )}
            {items.map((thread) => (
              <tr key={thread.id} data-testid="thread-row">
                <td className={`${TD} font-semibold`}>{studentLabel({ number: thread.studentNumber, name: thread.studentName })}</td>
                <td className={TD}>{formatSeoulDateTime(thread.createdAt)}</td>
                <td className={`${TD} max-w-48 truncate text-fg-muted`}>{thread.problemPreview ?? "-"}</td>
                <td className={`${TD} max-w-64 truncate`}>{thread.preview === "" ? "-" : thread.preview}</td>
                <td className={TD}>{thread.messageCount}개</td>
                <td className={TD}>
                  <button
                    type="button"
                    disabled={busy || !hydrated}
                    onClick={() => void view(thread.id)}
                    className={BTN}
                    aria-label={`${studentLabel({ number: thread.studentNumber, name: thread.studentName })} 대화 보기`}
                  >
                    대화 보기
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {nextCursor !== null && (
        <p className="mt-3">
          <button type="button" disabled={busy || !hydrated} onClick={() => void more()} className={BTN}>
            더 보기
          </button>
        </p>
      )}

      {open && (
        <section aria-labelledby="thread-heading" className={`${CARD} mt-6`} data-testid="thread-detail">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="thread-heading" className="text-xl font-semibold">
              {studentLabel({ number: open.studentNumber, name: open.studentName })}의 대화
            </h2>
            <button type="button" onClick={() => setOpen(null)} className={BTN}>
              닫기
            </button>
          </div>
          {open.problemBody && (
            <p className="mt-2 whitespace-pre-wrap rounded border border-line bg-bg-subtle p-3 text-cell">
              <span className="text-head text-fg-muted">문항</span>
              <br />
              {open.problemBody}
            </p>
          )}
          <ol className="mt-3 flex flex-col gap-2">
            {open.messages.map((m, i) => (
              <li key={m.id} data-role={m.role} className={`rounded px-3 py-2 ${m.role === "user" ? "bg-accent-soft" : "overflow-hidden border border-line bg-bg-subtle"}`}>
                <span className="text-cell text-fg-muted">
                  {m.role === "user" ? "학생" : "AI"} · {formatSeoulDateTime(m.createdAt)}
                </span>
                <p className="whitespace-pre-wrap">{m.role === "assistant" ? <MathText text={m.content} /> : m.content}</p>
                {isUnanswered(open.messages, i) && <p className="mt-1 text-cell text-fg-muted">{UNANSWERED_LABEL}</p>}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
