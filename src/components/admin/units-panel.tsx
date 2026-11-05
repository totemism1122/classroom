"use client";

import { ArrowDown, ArrowUp, ListChecks } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { getJson, postJson, putJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import type { TeacherUnitView } from "@/modules/problems/units";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 소단원 목록(이슈 #52, ADR 0018): 추가·순서 이동. 장·절·제목 수정, 해설 공개, 삭제, 문항은 소단원 화면에서 한다.
// 순서는 위·아래 버튼이 PUT units/order에 전체 id 배열을 보낸다(그 사이 다른 곳에서 바뀌었으면 409 → 목록을 다시 읽는다).

export type CourseHeader = { id: string; label: string; readOnly: boolean };
type Props = { course: CourseHeader; initialUnits: TeacherUnitView[] };

export function UnitsPanel({ course, initialUnits }: Props) {
  const [units, setUnits] = useState(initialUnits);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ chapter: "", section: "", title: "" });
  const hydrated = useHydrated(); // 입력과 버튼은 하이드레이션이 끝나야 쓸 수 있다(이슈 #24)

  const base = `/api/admin/courses/${course.id}/units`;
  const locked = course.readOnly || busy;
  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  const reload = async () => {
    const result = await getJson<{ units: TeacherUnitView[] }>(base);
    if (result.ok) setUnits(result.data.units);
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await postJson<{ unit: TeacherUnitView }>(base, form);
    setBusy(false);
    if (!result.ok) {
      fail(result.message ?? "소단원을 추가하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    setUnits((rows) => [...rows, { ...result.data.unit, problemCount: 0 }]);
    setForm((f) => ({ ...f, section: "", title: "" })); // 대단원은 이어서 같은 것을 쓰는 경우가 많다
    ok("소단원을 추가했습니다.");
  };

  const move = async (index: number, by: -1 | 1) => {
    const next = [...units];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    setBusy(true);
    const result = await putJson(`${base}/order`, { ids: next.map((unit) => unit.id) });
    if (result.ok) setUnits(next);
    else {
      fail(result.message ?? "순서를 바꾸지 못했습니다. 다시 시도해 주세요.");
      if (result.status === 409) await reload();
    }
    setBusy(false);
  };

  return (
    <>
      <p className="text-fg-muted">
        <Link href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </Link>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{course.label} 소단원·문항</h1>
      <p className="mt-1 text-fg-muted">소단원 {units.length}개 · 문항은 소단원을 열어 만듭니다.</p>

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 소단원과 문항을 고칠 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <section aria-labelledby="unit-add-heading" className={`${CARD} mt-6`}>
        <h2 id="unit-add-heading" className="text-xl font-semibold">
          소단원 추가
        </h2>
        <form onSubmit={create} className="mt-3 flex flex-wrap items-end gap-2" aria-labelledby="unit-add-heading">
          <fieldset disabled={!hydrated || locked} className="contents">
            <label className="flex flex-col gap-1">
              <span className={LABEL}>대단원</span>
              <input required maxLength={100} value={form.chapter} onChange={(e) => setForm({ ...form, chapter: e.target.value })} className={`${INPUT} w-56`} />
            </label>
            <label className="flex flex-col gap-1">
              <span className={LABEL}>소단원 표기 (예: 1-2)</span>
              <input required maxLength={20} value={form.section} onChange={(e) => setForm({ ...form, section: e.target.value })} className={`${INPUT} w-36`} />
            </label>
            <label className="flex min-w-56 flex-1 flex-col gap-1">
              <span className={LABEL}>소단원 제목</span>
              <input required maxLength={100} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className={INPUT} />
            </label>
            <button type="submit" className={BTN_PRIMARY}>
              소단원 추가
            </button>
          </fieldset>
        </form>
      </section>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">{course.label} 소단원</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>순서</th>
              <th scope="col" className={TH}>대단원</th>
              <th scope="col" className={TH}>표기</th>
              <th scope="col" className={TH}>제목</th>
              <th scope="col" className={TH}>문항</th>
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {units.length === 0 && (
              <tr>
                <td colSpan={6} className={`${TD} text-fg-muted`}>
                  아직 소단원이 없습니다. 위에서 소단원을 추가해 주세요.
                </td>
              </tr>
            )}
            {units.map((unit, index) => (
              <tr key={unit.id} data-testid="unit-row">
                <td className={`${TD} font-mono`}>{index + 1}</td>
                <td className={TD}>{unit.chapter}</td>
                <td className={TD}>{unit.section}</td>
                <td className={`${TD} font-semibold`}>{unit.title}</td>
                <td className={TD}>{unit.problemCount}개</td>
                <td className={TD}>
                  <div className="flex flex-wrap gap-2">
                    <Link href={`/admin/courses/${course.id}/units/${unit.id}`} aria-label={`${unit.section} ${unit.title} 열기`} className={BTN}>
                      <ListChecks aria-hidden className="size-5" />
                      문항·설정
                    </Link>
                    <button type="button" disabled={locked || !hydrated || index === 0} onClick={() => void move(index, -1)} className={BTN} aria-label={`${unit.section} ${unit.title} 위로`}>
                      <ArrowUp aria-hidden className="size-5" />
                      위로
                    </button>
                    <button
                      type="button"
                      disabled={locked || !hydrated || index === units.length - 1}
                      onClick={() => void move(index, 1)}
                      className={BTN}
                      aria-label={`${unit.section} ${unit.title} 아래로`}
                    >
                      <ArrowDown aria-hidden className="size-5" />
                      아래로
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
