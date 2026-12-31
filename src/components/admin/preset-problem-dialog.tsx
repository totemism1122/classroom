"use client";

import { MathLine } from "@/components/ai/math-text";
import { useEffect, useId, useRef, useState } from "react";
import { getJson } from "@/lib/api-client";
import { DIFFICULTY_LABEL } from "@/lib/difficulty";
import { excerptOf } from "@/modules/problems/excerpt";
import type { TeacherProblemView } from "@/modules/problems/problems";
import type { TeacherUnitView } from "@/modules/problems/units";
import { BTN, LABEL, SELECT } from "./ui";

// 템플릿 편집기에서 행에 미리 지정할 문항을 고르는 창(이슈 113, ADR 0022 결정 T). 내 강좌의 소단원·문항(비공개 포함)을 기존 교사 API로 읽는다.
// 고른 문항의 요약은 서버가 만드는 한 줄(`소단원 · 난이도 · 본문 앞부분`)과 같은 모양으로 화면에서 만든다(저장되는 것은 문항 id뿐이다).

export type PickedProblem = { id: string; summary: string; published: boolean };
type Props = { courseId: string; title: string; onPick: (problem: PickedProblem) => void; onClose: () => void };

export function PresetProblemDialog({ courseId, title, onPick, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [units, setUnits] = useState<TeacherUnitView[] | null>(null);
  const [unitId, setUnitId] = useState("");
  const [problems, setProblems] = useState<TeacherProblemView[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  useEffect(() => {
    let live = true;
    void getJson<{ units: TeacherUnitView[] }>(`/api/admin/courses/${courseId}/units`).then((result) => {
      if (!live) return;
      if (result.ok) setUnits(result.data.units);
      else setError(result.message ?? "소단원 목록을 읽지 못했습니다. 다시 시도해 주세요.");
    });
    return () => {
      live = false;
    };
  }, [courseId]);

  const chooseUnit = async (next: string) => {
    setUnitId(next);
    setProblems(null);
    setError(null);
    if (next === "") return;
    const result = await getJson<{ problems: TeacherProblemView[] }>(`/api/admin/courses/${courseId}/units/${next}/problems`);
    if (result.ok) setProblems(result.data.problems);
    else setError(result.message ?? "문항 목록을 읽지 못했습니다. 다시 시도해 주세요.");
  };

  const unit = units?.find((u) => u.id === unitId);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      data-testid="preset-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[90dvh] w-[min(40rem,calc(100vw-2rem))] overflow-auto rounded border border-line bg-bg p-6 text-fg shadow-lg backdrop:bg-fg/40"
    >
      <h2 id={titleId} className="text-xl font-semibold">
        {title}
      </h2>
      <p className="mt-1 text-fg-muted">내 강좌의 문항입니다. 비공개 문항도 지정할 수 있고, 학생에게는 공개한 뒤에 보입니다.</p>
      <label className="mt-3 flex flex-col gap-1">
        <span className={LABEL}>소단원</span>
        <select aria-label="소단원" value={unitId} disabled={units === null} onChange={(e) => void chooseUnit(e.target.value)} className={SELECT}>
          <option value="">{units === null ? "불러오는 중…" : units.length === 0 ? "소단원이 없습니다" : "소단원을 고르세요"}</option>
          {units?.map((u) => (
            <option key={u.id} value={u.id}>
              {u.section} {u.title} ({u.problemCount}문항)
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p role="alert" className="mt-2 text-danger">
          {error}
        </p>
      )}
      {unit && problems !== null && problems.length === 0 && <p className="mt-3 text-fg-muted">이 소단원에는 문항이 없습니다.</p>}
      <ul className="mt-3 flex flex-col gap-2" aria-label="문항 목록">
        {problems?.map((problem) => {
          const name = `${DIFFICULTY_LABEL[problem.difficulty]} ${problem.sort}번`;
          const excerpt = excerptOf(problem.bodyMd);
          return (
            <li key={problem.id} className="flex items-center gap-3 rounded border border-line p-2">
              <span className="min-w-0 flex-1">
                <span className="font-semibold">{name}</span> <span className="text-fg-muted">{problem.published ? "공개" : "비공개"}</span>
                <span className="block max-h-row truncate has-[.katex]:text-clip text-cell">
                  <MathLine text={excerpt} />
                </span>
              </span>
              <button
                type="button"
                aria-label={`${name} 이 문항으로 지정`}
                onClick={() => onPick({ id: problem.id, published: problem.published, summary: [`${unit!.section} ${unit!.title}`.trim(), DIFFICULTY_LABEL[problem.difficulty], excerpt].filter((part) => part !== "").join(" · ") })}
                className={BTN}
              >
                지정
              </button>
            </li>
          );
        })}
      </ul>
      <div className="mt-6 flex justify-end">
        <button type="button" onClick={onClose} className={BTN}>
          닫기
        </button>
      </div>
    </dialog>
  );
}
