"use client";

import { useCallback, useEffect, useState } from "react";
import { getJson, postJsonKeepalive, type ApiSuccess } from "@/lib/api-client";
import { DIFFICULTIES, DIFFICULTY_LABEL } from "@/lib/difficulty";
import { RenderedHtml } from "@/components/problems/rendered-html";
import { ProtectedSurface } from "@/components/protect/protected-surface";
import { useCaptureGuards } from "@/components/protect/use-capture-guards";
import { serverOffsetMs, type WatermarkStudent } from "@/components/protect/watermark";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { StudentAnswerView, StudentProblemView } from "@/modules/problems/problems";
import type { StudentUnitView } from "@/modules/problems/units";

// 학생 연습문제 화면(이슈 #54, ADR 0018 2·6절·이력 #54): 소단원 → 난이도 탭(하·중·상) → 한 번에 1문항(이전·다음). "확인"을 누르면 정답(과 공개된 해설)을 받는다.
// 문항 목록은 API로 받아 두고 DOM에는 현재 문항 하나만 그린다. 모든 화면 요소는 데이터를 받은 뒤에야 생기므로 서버 렌더에는 컨트롤이 없다(하이드레이션 전 입력 문제가 없다).
// 문항을 보는 동안의 시간(performance.now: 벽시계가 아니다)은 문항이 바뀌거나 가려지거나 화면이 닫힐 때 한 번 보낸다(POST …/view, keepalive).
// 인쇄하면 화면 전체가 사라진다(print:hidden).

type Props = { courseId: string; student: WatermarkStudent };
type Selection = { unitId: string; difficulty: ProblemDifficulty };
/** 받아 온 문항 목록과 그 요청 키(`소단원:난이도`): 선택이 바뀐 뒤에 늦게 온 응답·지난 목록을 화면에 쓰지 않으려고 키로 맞춘다. */
type Loaded = { key: string; problems: StudentProblemView[] };

const TAB = "inline-flex min-h-touch min-w-touch items-center justify-center rounded border px-4";
const BTN = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

/** 공개 문항이 있는 첫 소단원과 그 안에서 문항이 있는 첫 난이도 */
function firstSelection(units: StudentUnitView[]): Selection | null {
  const unit = units[0];
  if (!unit) return null;
  return { unitId: unit.id, difficulty: DIFFICULTIES.find((d) => unit.problemCounts[d] > 0) ?? "low" };
}

/** 같은 대단원끼리 묶는다(순서는 소단원 순서 그대로) */
function groupByChapter(units: StudentUnitView[]): { chapter: string; units: StudentUnitView[] }[] {
  const groups: { chapter: string; units: StudentUnitView[] }[] = [];
  for (const unit of units) {
    const last = groups[groups.length - 1];
    if (last?.chapter === unit.chapter) last.units.push(unit);
    else groups.push({ chapter: unit.chapter, units: [unit] });
  }
  return groups;
}

export function StudentProblems({ courseId, student }: Props) {
  const { obscured } = useCaptureGuards();
  const [units, setUnits] = useState<StudentUnitView[] | null>(null);
  const [unitsError, setUnitsError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [problemsError, setProblemsError] = useState<{ key: string; message: string } | null>(null);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, StudentAnswerView>>({});
  const [checking, setChecking] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [offsetMs, setOffsetMs] = useState(0);
  const [reload, setReload] = useState(0); // 소단원 목록 다시 불러오기

  // 서버 시각과 내 시계의 차이: 받은 응답마다 갱신한다(워터마크의 시각이 서버 시각이 되게).
  const noteServerClock = useCallback((result: ApiSuccess<unknown>) => {
    const offset = serverOffsetMs(result.serverDate, Date.now());
    if (offset !== null) setOffsetMs(offset);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getJson<{ units: StudentUnitView[] }>(`/api/courses/${courseId}/units`).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setUnitsError(result.message ?? "소단원 목록을 불러오지 못했습니다.");
        return;
      }
      noteServerClock(result);
      setUnitsError(null);
      setUnits(result.data.units);
      setSelection((current) => current ?? firstSelection(result.data.units));
    });
    return () => {
      cancelled = true;
    };
  }, [courseId, reload, noteServerClock]);

  const selUnit = selection?.unitId;
  const selDifficulty = selection?.difficulty;
  const key = selUnit && selDifficulty ? `${selUnit}:${selDifficulty}` : null;
  useEffect(() => {
    if (!selUnit || !selDifficulty || !key) return;
    let cancelled = false;
    void getJson<{ problems: StudentProblemView[] }>(`/api/courses/${courseId}/units/${selUnit}/problems?difficulty=${selDifficulty}`).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setProblemsError({ key, message: result.message ?? "문항을 불러오지 못했습니다." });
        return;
      }
      noteServerClock(result);
      setProblemsError(null);
      setLoaded({ key, problems: result.data.problems });
    });
    return () => {
      cancelled = true;
    };
  }, [courseId, selUnit, selDifficulty, key, noteServerClock]);

  const problems = loaded && loaded.key === key ? loaded.problems : null;
  const current = problems?.[index] ?? null;
  const currentId = current?.id ?? null;
  const answer = currentId ? answers[currentId] : undefined;

  // 열람 로그(ADR 0018 1절): 문항을 가려지지 않은 채 보는 동안을 한 번 보낸다. 문항이 바뀌거나 가려지거나 화면이 닫히면 보낸다.
  // bfcache에서 되살아나면(pageshow persisted) 다시 잰다.
  const [revived, setRevived] = useState(0);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRevived((n) => n + 1);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  useEffect(() => {
    if (!currentId || obscured) return;
    const startedAt = performance.now();
    let sent = false;
    const flush = () => {
      if (sent) return;
      sent = true;
      postJsonKeepalive(`/api/courses/${courseId}/problems/${currentId}/view`, { dwellMs: Math.round(performance.now() - startedAt) });
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [courseId, currentId, obscured, revived]);

  const select = (next: Selection) => {
    setSelection(next);
    setIndex(0);
    setAnswerError(null);
  };

  const check = async () => {
    if (!currentId) return;
    setChecking(true);
    setAnswerError(null);
    const result = await getJson<StudentAnswerView>(`/api/courses/${courseId}/problems/${currentId}/answer`);
    setChecking(false);
    if (!result.ok) {
      setAnswerError(result.message ?? "정답을 불러오지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    noteServerClock(result);
    setAnswers((all) => ({ ...all, [currentId]: result.data }));
  };

  const go = (to: number) => {
    setIndex(to);
    setAnswerError(null);
  };

  const unit = units?.find((u) => u.id === selection?.unitId);
  const shownError = problemsError && problemsError.key === key ? problemsError.message : null;

  return (
    <div className="print:hidden">
      <h1 className="text-2xl font-semibold">연습문제</h1>
      <p className="mt-2 text-fg-muted">연습문제는 학습용이며 평가 문항과 다릅니다. 화면은 복사·저장·인쇄할 수 없고, 화면 위에 내 번호와 시각이 표시됩니다.</p>

      {unitsError && (
        <div role="alert" className="mt-6 rounded border border-danger p-4 text-danger">
          <p>{unitsError}</p>
          <button type="button" className={`${BTN} mt-3`} onClick={() => setReload((n) => n + 1)}>
            다시 불러오기
          </button>
        </div>
      )}
      {!units && !unitsError && <p className="mt-6 text-fg-muted">불러오는 중…</p>}
      {units && units.length === 0 && <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">공개된 연습문제가 아직 없습니다.</p>}

      {units && unit && selection && (
        <>
          <div className="mt-6 flex flex-col gap-1">
            <label htmlFor="unit-select" className="text-head font-normal text-fg-muted">
              소단원
            </label>
            <select
              id="unit-select"
              value={selection.unitId}
              onChange={(event) => {
                const next = units.find((u) => u.id === event.target.value);
                if (next) select({ unitId: next.id, difficulty: DIFFICULTIES.find((d) => next.problemCounts[d] > 0) ?? "low" });
              }}
              className="min-h-touch rounded border border-line-strong bg-bg px-3"
            >
              {groupByChapter(units).map((group) => (
                <optgroup key={group.chapter} label={group.chapter}>
                  {group.units.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.section} {u.title}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div role="tablist" aria-label="난이도" className="mt-4 flex flex-wrap gap-2">
            {DIFFICULTIES.map((difficulty) => {
              const count = unit.problemCounts[difficulty];
              const active = selection.difficulty === difficulty;
              return (
                <button
                  key={difficulty}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={count === 0}
                  onClick={() => select({ unitId: selection.unitId, difficulty })}
                  className={`${TAB} ${active ? "border-accent bg-accent-soft font-semibold text-accent" : "border-line-strong bg-bg hover:bg-accent-soft"} disabled:cursor-not-allowed disabled:text-fg-muted`}
                >
                  {DIFFICULTY_LABEL[difficulty]} ({count})
                </button>
              );
            })}
          </div>

          {shownError && (
            <p role="alert" className="mt-4 rounded border border-danger p-3 text-danger">
              {shownError}
            </p>
          )}
          {!problems && !shownError && <p className="mt-4 text-fg-muted">문항을 불러오는 중…</p>}

          {problems && current && (
            <div className="mt-4" role="tabpanel">
              <ProtectedSurface student={student} serverOffsetMs={offsetMs} obscured={obscured}>
                <div className="min-h-48 p-4">
                  <p className="text-head font-normal text-fg-muted" data-testid="problem-label">
                    {DIFFICULTY_LABEL[current.difficulty]} {index + 1}번
                  </p>
                  <RenderedHtml key={current.id} html={current.bodyHtml} images="canvas" data-testid="problem-body" className="mt-2" />
                  {answer && (
                    <div className="mt-4 border-t border-line pt-4" data-testid="problem-answer">
                      <h2 className="font-semibold">정답</h2>
                      {answer.answerHtml === "" ? <p className="mt-2 text-fg-muted">(등록된 정답이 없습니다)</p> : <RenderedHtml key={`${current.id}-answer`} html={answer.answerHtml} images="canvas" className="mt-2" />}
                      {answer.solutionHtml !== undefined && (
                        <>
                          <h2 className="mt-4 font-semibold">해설</h2>
                          {answer.solutionHtml === "" ? <p className="mt-2 text-fg-muted">(등록된 해설이 없습니다)</p> : <RenderedHtml key={`${current.id}-solution`} html={answer.solutionHtml} images="canvas" className="mt-2" />}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </ProtectedSurface>

              {answerError && (
                <p role="alert" className="mt-3 rounded border border-danger p-3 text-danger">
                  {answerError}
                </p>
              )}
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button type="button" className={BTN} disabled={index === 0} onClick={() => go(index - 1)}>
                  이전
                </button>
                <span data-testid="problem-counter" className="px-2 text-cell">
                  {index + 1} / {problems.length}
                </span>
                <button type="button" className={BTN} disabled={index >= problems.length - 1} onClick={() => go(index + 1)}>
                  다음
                </button>
                <button type="button" className={`${BTN_PRIMARY} ml-auto`} disabled={checking || answer !== undefined} onClick={check}>
                  {answer ? "확인했습니다" : "확인"}
                </button>
              </div>
            </div>
          )}
          {problems && !current && <p className="mt-4 rounded border border-line bg-bg-subtle p-4 text-fg-muted">이 난이도에는 공개된 문항이 없습니다.</p>}
        </>
      )}
    </div>
  );
}
