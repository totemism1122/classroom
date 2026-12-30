"use client";

import Link from "next/link";
import { useState } from "react";
import { deleteRequest, getJson, postJson } from "@/lib/api-client";
import { courseLabel, studentLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { Candidate, LinkOverview, LinkStudent, LinkView } from "@/modules/courses/links";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, LABEL, SELECT } from "./ui";

// 두 과목 학생 묶기(ADR 0038, 이슈 297). 이름이 같은 후보를 반·번호·과목과 함께 보이고, 교사가 골라 확인창을 거쳐 묶는다. 저절로 묶지 않는다.

type Year = { id: string; year: number; readOnly: boolean };
type Props = { years: Year[]; initial: LinkOverview | null };

const describe = (s: LinkStudent) => `${courseLabel(s)} ${studentLabel(s)}${s.inactive ? " (비활성)" : ""}`;

/** 학년·반·번호까지 같은 후보(동명이인 제외). "모두 선택"이 고르는 대상이다. */
const sameSeat = (c: Candidate) => !c.homonym && new Set(c.students.map((s) => `${s.grade}-${s.classNo}-${s.number}`)).size === 1;

export function StudentLinksPanel({ years, initial }: Props) {
  const [yearId, setYearId] = useState(years[0]?.id ?? "");
  const [data, setData] = useState(initial);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [manual, setManual] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<LinkStudent[][] | null>(null);
  const [unlinking, setUnlinking] = useState<LinkView | null>(null);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated();
  const readOnly = years.find((y) => y.id === yearId)?.readOnly ?? false;

  const load = async (id: string) => {
    const result = await getJson<LinkOverview>(`/api/admin/student-links?schoolYearId=${id}`);
    if (result.ok) setData(result.data);
    else setMessage({ kind: "error", text: "목록을 불러오지 못했습니다. 화면을 새로고침해 주세요." });
  };
  const reset = () => {
    setSelected(new Set());
    setManual([]);
  };
  const changeYear = (id: string) => {
    setYearId(id);
    setData(null);
    setMessage(null);
    reset();
    void load(id);
  };

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const groups = (data?.candidates ?? []).map((c) => c.students.filter((s) => selected.has(s.id))).filter((g) => g.length >= 2);
  const chosen = manual.map((id) => data?.students.find((s) => s.id === id)).filter((s) => s !== undefined);

  const finish = async (ok: boolean, failure: string | null | undefined, text: string) => {
    if (ok) {
      reset();
      setMessage({ kind: "ok", text });
    } else setMessage({ kind: "error", text: failure ?? "처리하지 못했습니다. 다시 시도해 주세요." });
    await load(yearId);
    setBusy(false);
    setConfirming(null);
    setUnlinking(null);
  };
  const link = async () => {
    if (!confirming) return;
    setBusy(true);
    const result = await postJson("/api/admin/student-links", { groups: confirming.map((g) => g.map((s) => ({ id: s.id, name: s.name }))) });
    await finish(result.ok, result.ok ? undefined : result.message, `${confirming.length}묶음을 묶었습니다.`);
  };
  const unlink = async () => {
    if (!unlinking) return;
    setBusy(true);
    const result = await deleteRequest(`/api/admin/student-links/${unlinking.id}`);
    await finish(result.ok, result.ok ? undefined : result.message, "묶음을 풀었습니다.");
  };

  return (
    <>
      <p className="text-fg-muted">
        <Link href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </Link>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">두 과목 학생 묶기</h1>
      <p className="mt-1 text-fg-muted">내 강좌 가운데 두 과목 이상을 듣는 학생의 줄을 확인해 묶습니다. 저절로 묶이지 않습니다.</p>

      <PanelMessage message={message} />

      {years.length === 0 ? (
        <p className="mt-6">강좌가 없습니다.</p>
      ) : (
        <label className="mt-4 flex flex-col gap-1 md:max-w-xs">
          <span className={LABEL}>학년도</span>
          <select value={yearId} onChange={(event) => changeYear(event.target.value)} disabled={!hydrated || busy} className={SELECT}>
            {years.map((y) => (
              <option key={y.id} value={y.id}>
                {y.year}학년도{y.readOnly ? " (읽기 전용)" : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      {readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 묶음을 풀 수만 있습니다.
        </p>
      )}

      {data && (
        <>
          {!readOnly && (
            <section aria-labelledby="candidates-heading" className={`${CARD} mt-6`}>
              <h2 id="candidates-heading" className="text-xl font-semibold">
                이름이 같은 후보
              </h2>
              {data.candidates.length === 0 ? (
                <p className="mt-2 text-fg-muted">후보가 없습니다.</p>
              ) : (
                <>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button type="button" disabled={!hydrated || busy} className={BTN} onClick={() => setSelected(new Set(data.candidates.filter(sameSeat).flatMap((c) => c.students.map((s) => s.id))))}>
                      학년·반·번호까지 같은 후보 모두 선택
                    </button>
                    <button type="button" disabled={busy || groups.length === 0} className={BTN_PRIMARY} onClick={() => setConfirming(groups)}>
                      선택한 {groups.length}묶음 묶기
                    </button>
                  </div>
                  <ul className="mt-3 grid gap-3 lg:grid-cols-2">
                    {data.candidates.map((c) => (
                      <li key={c.name}>
                        <fieldset className="rounded border border-line p-3">
                          <legend className="px-1 font-semibold">
                            {c.name}
                            {c.homonym && " "}
                            {c.homonym && <span className="ml-1 rounded border border-warning px-2 font-normal">동명이인 있음</span>}
                          </legend>
                          {c.students.map((s) => (
                            <label key={s.id} className="flex min-h-touch items-center gap-2">
                              <input type="checkbox" className="size-5" checked={selected.has(s.id)} onChange={() => toggle(s.id)} disabled={!hydrated || busy} />
                              <span>
                                {describe(s)}
                                {s.linkId && <span className="text-fg-muted"> (이미 묶임)</span>}
                              </span>
                            </label>
                          ))}
                        </fieldset>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}

          {!readOnly && (
            <section aria-labelledby="manual-heading" className={`${CARD} mt-6`}>
              <h2 id="manual-heading" className="text-xl font-semibold">
                직접 골라 묶기
              </h2>
              <p className="mt-1 text-fg-muted">이름 표기가 달라 후보에 없는 학생은 여기에서 고릅니다.</p>
              <label className="mt-3 flex flex-col gap-1 md:max-w-md">
                <span className={LABEL}>학생 더하기</span>
                <select value="" onChange={(event) => setManual((ids) => [...ids, event.target.value])} disabled={!hydrated || busy} className={SELECT}>
                  <option value="">학생을 고르세요</option>
                  {data.students
                    .filter((s) => !manual.includes(s.id))
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {describe(s)}
                      </option>
                    ))}
                </select>
              </label>
              <ul className="mt-2" data-testid="manual-chosen">
                {chosen.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-2">
                    <span>{describe(s)}</span>
                    <button type="button" className={BTN} aria-label={`${describe(s)} 빼기`} onClick={() => setManual((ids) => ids.filter((id) => id !== s.id))}>
                      빼기
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" disabled={busy || chosen.length < 2} className={`${BTN_PRIMARY} mt-3`} onClick={() => setConfirming([chosen])}>
                고른 학생 묶기
              </button>
            </section>
          )}

          <section aria-labelledby="links-heading" className={`${CARD} mt-6`}>
            <h2 id="links-heading" className="text-xl font-semibold">
              묶은 학생 {data.links.length}명
            </h2>
            <ul className="mt-2 flex flex-col gap-2" data-testid="link-list">
              {data.links.map((l) => (
                <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2">
                  <span>{l.members.map(describe).join(" · ")}</span>
                  <button type="button" className={BTN} disabled={!hydrated || busy} aria-label={`${describe(l.members[0])} 묶음 풀기`} onClick={() => setUnlinking(l)}>
                    풀기
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      <ConfirmDialog open={confirming !== null} title="묶기 전에 확인해 주세요" confirmLabel="묶기" pending={busy} onConfirm={() => void link()} onCancel={() => setConfirming(null)}>
        <p>두 줄이 같은 학생인지 확인해 주세요. 잘못 묶으면 다른 학생의 표와 AI에 들어가 읽고, 쓰고, 제출할 수 있습니다. 나중에 풀어도 그 사이에 한 일은 남습니다.</p>
        <p>자동 로그인을 허용하지 않는 과목이 들어가면, 묶은 과목 모두에서 ‘이 기기 기억’이 해제되어 다음에는 코드를 다시 입력합니다.</p>
        <ul className="max-h-60 overflow-y-auto">
          {confirming?.map((g) => <li key={g[0].id}>{g.map(describe).join(" · ")}</li>)}
        </ul>
      </ConfirmDialog>
      <ConfirmDialog open={unlinking !== null} title="묶음을 풀까요?" confirmLabel="풀기" pending={busy} onConfirm={() => void unlink()} onCancel={() => setUnlinking(null)}>
        <p>{unlinking?.members.map(describe).join(" · ")}</p>
        <p>학생은 묶은 과목 모두에서 로그아웃되고 ‘이 기기 기억’도 해제됩니다. 학생의 자료는 그대로 남습니다.</p>
      </ConfirmDialog>
    </>
  );
}
