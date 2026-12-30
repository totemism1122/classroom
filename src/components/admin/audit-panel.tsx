"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import type { AuditPage as Page } from "@/modules/audit/read";
import { getJson } from "@/lib/api-client";
import { actionFilterGroups, actionLabel } from "@/lib/audit-actions";
import { formatSeoulDateTime } from "@/lib/format";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, INPUT, LABEL, SELECT, TD, TH } from "./ui";

// 감사 기록 조회(ADR 0023). 범위는 서버가 건다: 내 강좌 · 내 계정 · (owner만) 학교 전체. 읽기 전용이다.

type Scope = "courses" | "account" | "system";
type Item = Page["items"][number];
type Filters = { courseId: string; action: string; from: string; to: string };

const EMPTY: Filters = { courseId: "", action: "", from: "", to: "" };
const TAB_LABEL: Record<Scope, string> = { courses: "내 강좌", account: "내 계정", system: "학교 전체" };
const TAB_HELP: Record<Scope, string> = {
  courses: "내 강좌에서 일어난 일입니다. 다른 교사의 강좌와 지운 강좌의 기록은 보이지 않습니다.",
  account: "내 계정이 한 일(로그인, 비밀번호 변경 등)입니다. 모르는 로그인이 있으면 먼저 「내 계정」에서 비밀번호를 바꾸고 관리 교사에게 알려 주세요.",
  system: "강좌가 없는 모든 기록입니다: 교사 계정 관리, 학년도, 로그인 잠금 같은 시스템 기록. 관리 교사만 볼 수 있습니다.",
};

function query(scope: Scope, filters: Filters, cursor: string | null): string {
  const p = new URLSearchParams({ scope, limit: "50" });
  if (scope === "courses" && filters.courseId) p.set("courseId", filters.courseId);
  if (filters.action) p.set("action", filters.action);
  if (filters.from) p.set("from", filters.from);
  if (filters.to) p.set("to", filters.to);
  if (cursor) p.set("cursor", cursor);
  return `/api/admin/audit?${p}`;
}

const metaText = (item: Item) => [item.target, item.meta ? JSON.stringify(item.meta) : null].filter(Boolean).join(" ");

export function AuditPanel({ courses, isOwner, initial }: { courses: { id: string; label: string }[]; isOwner: boolean; initial: Page }) {
  const [scope, setScope] = useState<Scope>("courses");
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [items, setItems] = useState<Item[]>(initial.items);
  const [next, setNext] = useState<string | null>(initial.nextCursor);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const request = useRef(0); // 늦게 온 이전 응답이 새 목록을 덮지 않게 한다
  const courseNames = new Map(courses.map((c) => [c.id, c.label]));
  const scopes: Scope[] = isOwner ? ["courses", "account", "system"] : ["courses", "account"];

  const load = async (s: Scope, filters: Filters, cursor: string | null) => {
    const mine = ++request.current;
    setLoading(true);
    setMessage(null);
    const result = await getJson<Page>(query(s, filters, cursor));
    if (mine !== request.current) return;
    if (result.ok) {
      setItems((prev) => (cursor ? [...prev, ...result.data.items] : result.data.items));
      setNext(result.data.nextCursor);
    } else {
      // '더 보기' 실패는 다음 쪽 위치를 남겨 다시 누를 수 있게 한다
      if (!cursor) {
        setItems([]);
        setNext(null);
      }
      setMessage({ kind: "error", text: result.message ?? "기록을 불러오지 못했습니다. 다시 시도해 주세요." });
    }
    setLoading(false);
  };

  const pick = (s: Scope) => {
    setDraft(EMPTY);
    setApplied(EMPTY);
    setScope(s);
    void load(s, EMPTY, null);
  };

  // 탭 키보드 조작: 화살표는 옆으로(끝에서 반대편), Home·End는 처음·끝. 옮기면 곧바로 고른다.
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return; // 조합키는 브라우저 몫(Alt+←는 '뒤로')
    const at = scopes.indexOf(scope);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + scopes.length, Home: 0, End: scopes.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const s = scopes[to % scopes.length];
    document.getElementById(`audit-tab-${s}`)?.focus();
    if (s !== scope) pick(s);
  };

  return (
    <>
      <h1 className="text-2xl font-semibold">감사 기록</h1>
      <p className="mt-1 text-fg-muted">{TAB_HELP[scope]}</p>

      <div className="mt-4 flex flex-wrap items-center gap-2" role="tablist" aria-label="기록 범위" onKeyDown={onTabKey}>
        {scopes.map((s) => (
          <button key={s} id={`audit-tab-${s}`} type="button" role="tab" aria-selected={scope === s} aria-controls="audit-panel" tabIndex={scope === s ? 0 : -1} onClick={() => pick(s)} className={`${BTN} ${scope === s ? "bg-accent-soft font-semibold" : ""}`}>
            {TAB_LABEL[s]}
          </button>
        ))}
      </div>

      <div id="audit-panel" role="tabpanel" aria-labelledby={`audit-tab-${scope}`}>
        <form
          aria-label="기록 거르기"
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setApplied(draft);
            void load(scope, draft, null);
          }}
        >
          {scope === "courses" && (
            <label className="flex flex-col gap-1">
              <span className={LABEL}>강좌</span>
              <select value={draft.courseId} onChange={(e) => setDraft({ ...draft, courseId: e.target.value })} className={`${SELECT} w-64`}>
                <option value="">내 강좌 전체</option>
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex flex-col gap-1">
            <span className={LABEL}>행위</span>
            <select value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} className={`${SELECT} w-64`}>
              <option value="">모든 행위</option>
              {actionFilterGroups(scope, isOwner).map((group) => (
                <optgroup key={group.all.value} label={group.label}>
                  {[group.all, ...group.options].map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>시작 날짜</span>
            <input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>끝 날짜</span>
            <input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} className={INPUT} />
          </label>
          <button type="submit" className={BTN}>
            조회
          </button>
        </form>

        <PanelMessage message={message} />

        <div className="mt-6 overflow-x-auto">
          <table className="w-full border-collapse text-cell" aria-busy={loading}>
            <caption className="sr-only">{TAB_LABEL[scope]} 감사 기록</caption>
            <thead>
              <tr>
                <th scope="col" className={TH}>시각</th>
                <th scope="col" className={TH}>행위자</th>
                {scope === "courses" && (
                  <th scope="col" className={TH}>강좌</th>
                )}
                <th scope="col" className={TH}>행위</th>
                <th scope="col" className={TH}>대상·내용</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} data-testid="audit-row">
                  <td className={`${TD} whitespace-nowrap`}>{formatSeoulDateTime(item.createdAt)}</td>
                  <td className={TD}>{item.actorLabel ?? "-"}</td>
                  {scope === "courses" && <td className={TD}>{(item.courseId && courseNames.get(item.courseId)) || "-"}</td>}
                  <td className={TD}>{actionLabel(item.action)}</td>
                  <td className={`${TD} break-all text-fg-muted`}>{item.detail ?? (metaText(item) || "-")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && items.length === 0 && !message && <p className="mt-4 text-fg-muted">조건에 맞는 기록이 없습니다.</p>}
        </div>

        {next && (
          <button type="button" disabled={loading} onClick={() => void load(scope, applied, next)} className={`${BTN} mt-4`}>
            더 보기
          </button>
        )}
      </div>
    </>
  );
}
