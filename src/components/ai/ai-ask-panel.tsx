"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTabAccess } from "@/components/access/use-tab-access";
import { SteadyTextarea } from "@/components/steady-textarea";
import { getJson, type ApiResult } from "@/lib/api-client";
import { registerBeforeLogout } from "@/lib/logout-hooks";
import type { AiQuota } from "@/modules/ai/limits";
import { AI_ASSESSMENT_BLOCK_MESSAGE, AI_OTHER_ASSESSMENT_MESSAGE, isUnanswered, UNANSWERED_LABEL } from "@/modules/ai/constants";
import { MathText } from "./math-text";
import { createSseParser, quotaText, savedNotice, threadIdOf } from "./sse";

// 문항 옆 AI 질문 창(이슈 149). 문항을 바꾸면 key로 새로 만든다(문항마다 따로 이어 가는 질답).
// 학교·강좌의 AI가 꺼져 있으면(GET threads/mine의 available=false) 아무것도 그리지 않는다. 남은 횟수와 예산·하루 상한의 까닭은 quota로 보이고(이슈 270), 시간 밖은 질문을 보낼 때 서버 메시지로 알린다.
// 수행평가가 진행 중이면(이슈 193) 서버 시계 기준 상태(access의 aiBlock, 묶인 다른 과목 포함)를 따라가 보내기를 잠그고 이유를 보인다. 막는 것은 서버의 423이다.
// 답은 SSE로 한 조각씩 받아 화면에 붙인다. 화면을 닫아도 서버는 끝까지 받아 기록한다.
// 연결이 끊기면 서버가 기록했을 수 있으므로(이슈 150) "다시 보내기"를 내기 전에 내 기록(threads/mine)을 다시 읽어 확인한다. 저장됐으면 그대로 보여 주고 다시 보내기는 없다.
// 끊긴 시점이 첫 글자 전이든 뒤든(이슈 151) 서버가 아직 받는 중일 수 있어, 몇 초 간격으로 기록을 몇 번 다시 읽어 저장되면 반영한다(그동안 보내기 버튼은 막혀 있다). 다시 확인해도 기록이 없을 때만
// 첫 글자 전이면 "다시 보내기"를 내고(서버가 아직 받는 중일 수 있어 보냈는지는 모른다), 글자를 받은 뒤면 중복 질문·비용을 피하려고 다시 보내기 없이 "기록에서 확인"만 안내한다.

type Message = { id: string; role: "user" | "assistant"; content: string; failed?: string };
type Mine = { available: boolean; quota: AiQuota | null; threads: { id: string; messages: Message[] }[] };

/** 답이 끊긴 뒤 기록을 다시 읽는 간격과 횟수(서버는 끊긴 뒤에도 끝까지 받아 기록한다) */
const RECHECK_MS = 3000;
const RECHECK_TRIES = 8;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const FIELD = "w-full rounded border border-line-strong bg-bg px-3 py-2";
const BTN_RETRY = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

export function AiAskPanel({ courseId, problemId }: { courseId: string; problemId: string }) {
  const [available, setAvailable] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [work, setWork] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [quota, setQuota] = useState<AiQuota | null>(null);
  const quotaSerial = useRef(0); // 늦게 온 옛 응답이 새 값을 덮지 않게
  const serial = useRef(0);
  const savedUsers = useRef(0); // 서버에 저장된 내 질문 수(연결이 끊겼을 때 저장 여부 비교 기준)
  const alive = useRef(true);

  const session = useTabAccess(courseId, available ? "aiBlock" : null);
  const blockMessage = session.poll.data?.aiBlock.other ? AI_OTHER_ASSESSMENT_MESSAGE : AI_ASSESSMENT_BLOCK_MESSAGE;
  const blocked = session.phase === "open" || session.phase === "closing";
  // 평가가 끝나면 그동안 받은 평가 거부 안내를 지운다(다른 안내는 남긴다).
  const [wasBlocked, setWasBlocked] = useState(false);
  if (blocked !== wasBlocked) {
    setWasBlocked(blocked);
    if (!blocked && notice === AI_ASSESSMENT_BLOCK_MESSAGE) setNotice(null);
  }

  // 질문 칸과 「내 풀이」는 화면에만 있다: 과목을 바꾸면 사라지므로 묻는다(ADR 0038 6절).
  const typed = question.trim() !== "" || work.trim() !== "";
  useEffect(() => {
    if (!typed) return;
    return registerBeforeLogout(async (reason) => (reason === "switch" ? "입력해 둔 AI 질문과 「내 풀이」는 과목을 바꾸면 사라집니다." : null));
  }, [typed]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getJson<Mine>(`/api/courses/${courseId}/ai/threads/mine?problemId=${problemId}`).then((result) => {
      if (cancelled || !result.ok) return;
      setAvailable(result.data.available);
      setQuota(result.data.quota);
      const latest = result.data.threads[0];
      if (latest) {
        setThreadId(latest.id);
        setMessages(latest.messages);
        savedUsers.current = latest.messages.filter((m) => m.role === "user").length;
      }
    });
    return () => {
      cancelled = true;
    };
  }, [courseId, problemId]);

  // 남은 횟수는 서버가 센 값만 쓴다: 창을 열 때, 질문이 끝날 때, 화면으로 돌아올 때(다른 탭), 서울 자정이 지날 때 다시 읽는다.
  const refreshQuota = useCallback(async () => {
    const mark = ++quotaSerial.current;
    const result = await getJson<Mine>(`/api/courses/${courseId}/ai/threads/mine?problemId=${problemId}`);
    if (result.ok && mark === quotaSerial.current) setQuota(result.data.quota);
  }, [courseId, problemId]);

  useEffect(() => {
    if (!available) return;
    let reading = false; // focus와 visibilitychange는 함께 온다: 읽는 중이면 다시 읽지 않는다
    const back = async () => {
      if (document.visibilityState !== "visible" || reading) return;
      reading = true;
      await refreshQuota();
      reading = false;
    };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [available, refreshQuota]);

  useEffect(() => {
    if (!quota) return;
    const timer = setTimeout(() => void refreshQuota(), quota.resetInMs + 1000);
    return () => clearTimeout(timer);
  }, [quota, refreshQuota]);

  if (!available) return null;

  const ask = async (given?: string) => {
    await send(given);
    await refreshQuota();
  };

  const send = async (given?: string) => {
    const text = (given ?? question).trim();
    if (text === "" || sending || blocked) return;
    setSending(true);
    setNotice(null);
    const mark = ++serial.current;
    // 실패해 남은 질문 말풍선(다시 보내기)은 이 시도가 대신한다.
    setMessages((all) => [...all.filter((m) => !m.failed), { id: `u${mark}`, role: "user", content: text }, { id: `a${mark}`, role: "assistant", content: "" }]);
    setQuestion((current) => (current.trim() === text ? "" : current));
    // 답을 한 글자도 못 받은 질문은 칸에 되돌려 준다(이슈 264). 그 사이 새로 쓴 글은 덮지 않는다.
    const giveBack = () => setQuestion((current) => (current === "" ? text : current));
    const extra = work.trim() === "" ? {} : { work: work.trim() };
    let failed: string | null = null;
    let disconnected = false;
    let recorded = false; // 서버가 이 질문을 기록했다고 알렸는가(done, 또는 질문이 기록된 error)
    let gotText = false; // 답을 한 조각이라도 받았는가
    let saveFailed = false; // 서버가 받은 답을 저장하지 못했다고 알렸는가
    try {
      const res = await fetch(`/api/courses/${courseId}/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify(threadId ? { threadId, message: text, ...extra } : { problemId, message: text, ...extra }),
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        failed = body?.error?.message ?? "질문을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.";
      } else {
        const parse = createSseParser();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const event of parse(decoder.decode(value, { stream: true }))) {
            const id = threadIdOf(event);
            if (id !== null) {
              setThreadId(id);
              recorded = true;
            }
            if (event.type === "text") {
              gotText = true;
              setMessages((all) => all.map((m) => (m.id === `a${mark}` ? { ...m, content: m.content + event.text } : m)));
            } else if (event.type === "error") {
              failed = event.message;
              saveFailed = event.code === "record_failed";
            }
          }
        }
        // 끝 표시(done·error) 없이 스트림이 닫혔다: 받은 글자가 있으면 끊긴 것이고, 없으면 답을 못 받은 것이다.
        if (failed === null && !recorded) {
          if (gotText) disconnected = true;
          else failed = "답을 받지 못했습니다. 잠시 후 다시 시도해 주세요.";
        }
      }
    } catch {
      disconnected = true;
    }
    if (recorded) savedUsers.current += 1;
    if (disconnected) {
      // 끊긴 연결: 서버는 끝까지 받아 기록한다. 저장됐으면 그 기록을 보여 주고 다시 보내기를 내지 않는다.
      // 서버가 아직 받는 중일 수 있으므로 간격을 두고 몇 번 더 확인한다(첫 확인은 바로).
      let check: ApiResult<Mine> | null = null;
      for (let attempt = 0; attempt < RECHECK_TRIES; attempt++) {
        if (attempt > 0) await sleep(RECHECK_MS);
        if (!alive.current) return;
        check = await getJson<Mine>(`/api/courses/${courseId}/ai/threads/mine?problemId=${problemId}`);
        const thread = check.ok ? (threadId ? check.data.threads.find((t) => t.id === threadId) : check.data.threads[0]) : undefined;
        const count = thread?.messages.filter((m) => m.role === "user").length ?? 0;
        if (thread && count > savedUsers.current) {
          savedUsers.current = count;
          setThreadId(thread.id);
          setMessages(thread.messages);
          setNotice(savedNotice(thread.messages));
          if (thread.messages.at(-1)?.role === "user") giveBack();
          setSending(false);
          return;
        }
      }
      if (gotText) {
        // 저장 여부를 아직 모른다: 다시 보내면 중복 질문·비용이 되므로 보내지 못했다고 하지 않는다. 받은 글자는 그대로 둔다.
        setNotice("답이 끊겼습니다. 잠시 뒤 기록에서 확인하세요.");
        setSending(false);
        return;
      }
      if (check && !check.ok) {
        // 저장 여부를 알 수 없으면 다시 보내지 않는다(중복 질문·비용). 기록을 열어 확인하게 한다.
        setNotice("연결이 끊겼고 저장 여부를 확인하지 못했습니다. 잠시 뒤 화면을 다시 열어 확인해 주세요.");
        setMessages((all) => all.filter((m) => !(m.id === `a${mark}` && m.content === "")));
        giveBack();
        setSending(false);
        return;
      }
      failed = "연결이 끊겨 질문을 보냈는지 확인하지 못했습니다. 잠시 뒤 화면을 다시 열어 확인하거나 다시 보내 주세요.";
    }
    if (failed !== null) {
      setNotice(failed);
      if (!gotText) giveBack();
      // 기록되지 않은 질문은 까닭을 표시해 다시 보낼 수 있게 하고, 빈 답 자리는 지운다.
      const label = saveFailed && gotText ? "저장하지 못했습니다." : "답을 받지 못했습니다.";
      setMessages((all) =>
        all.filter((m) => !(m.id === `a${mark}` && m.content === "")).map((m) => (m.id === `u${mark}` && !recorded ? { ...m, failed: label } : m)),
      );
    }
    setSending(false);
  };

  return (
    <section aria-label="AI에게 질문" className="mt-6 rounded border border-line p-4 print:hidden" data-testid="ai-panel">
      <h2 className="font-semibold">AI에게 질문</h2>
      <p className="mt-1 text-cell text-fg-muted">AI는 정답을 알려 주지 않고 다음 한 걸음만 안내합니다. 이름·번호는 AI에게 보내지 않습니다. 답이 틀릴 수 있어요. 대화는 선생님이 볼 수 있어요.</p>

      {messages.length > 0 && (
        <ol className="mt-3 flex flex-col gap-2" aria-live="polite" data-testid="ai-messages">
          {messages.map((m, i) => (
            <li key={m.id} data-role={m.role} className={`rounded px-3 py-2 ${m.role === "user" ? "bg-accent-soft" : "overflow-hidden border border-line bg-bg-subtle"}`}>
              <span className="text-cell text-fg-muted">{m.role === "user" ? "나" : "AI"}</span>
              <p className="whitespace-pre-wrap">{m.content === "" ? "답을 쓰는 중…" : m.role === "assistant" ? <MathText text={m.content} /> : m.content}</p>
              {!m.failed && isUnanswered(messages, i) && <p className="mt-1 text-cell text-fg-muted">{UNANSWERED_LABEL}</p>}
              {m.failed && (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <span className="text-cell text-danger">{m.failed}</span>
                  <button type="button" className={BTN_RETRY} disabled={sending || blocked} onClick={() => void ask(m.content)}>
                    다시 보내기
                  </button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      {/* 평가 안내가 아래에 있으면 서버의 같은 문구는 겹쳐 보이지 않는다 */}
      {notice && !(blocked && notice === AI_ASSESSMENT_BLOCK_MESSAGE) && (
        <p role="alert" className="mt-3 rounded border border-danger p-3 text-danger">
          {notice}
        </p>
      )}

      {blocked && (
        <p role="status" data-testid="ai-assessment-blocked" className="mt-3 rounded border border-warning p-3 text-warning">
          {blockMessage}
        </p>
      )}

      <form
        className="mt-3 flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void ask();
        }}
      >
        <label htmlFor="ai-question" className="text-head font-normal text-fg-muted">
          질문
        </label>
        <SteadyTextarea id="ai-question" className={FIELD} rows={2} maxLength={1000} value={question} onChange={setQuestion} />
        <details>
          <summary className="inline-flex min-h-touch cursor-pointer items-center text-cell text-fg-muted">내 풀이 함께 보내기(선택)</summary>
          <SteadyTextarea aria-label="내 풀이" className={FIELD} rows={3} maxLength={2000} value={work} onChange={setWork} />
        </details>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={BTN_PRIMARY} disabled={sending || blocked || question.trim() === ""}>
            {sending ? "답하는 중…" : "질문하기"}
          </button>
          {quota && (
            <p role="status" data-testid="ai-quota" className="text-cell text-fg-muted">
              {quotaText(quota)}
            </p>
          )}
        </div>
      </form>
    </section>
  );
}
