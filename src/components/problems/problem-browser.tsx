"use client";

import { useCallback, useEffect, useState } from "react";
import { getJson, type ApiSuccess } from "@/lib/api-client";
import { DIFFICULTIES, DIFFICULTY_LABEL } from "@/lib/difficulty";
import { PortfolioStatus, usePortfolioAdder } from "@/components/problems/add-to-portfolio";
import { AiAskPanel } from "@/components/ai/ai-ask-panel";
import { RenderedHtml } from "@/components/problems/rendered-html";
import { ProtectedSurface } from "@/components/protect/protected-surface";
import { TwoPane } from "@/components/shell/two-pane";
import { useCaptureGuards } from "@/components/protect/use-capture-guards";
import { serverOffsetMs, type WatermarkStudent } from "@/components/protect/watermark";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { StudentAnswerView, StudentProblemView } from "@/modules/problems/problems";
import type { StudentUnitView } from "@/modules/problems/units";

// 학생 문항 보기(이슈 #54, ADR 0018 2·6절·이력 #54): 소단원 → 난이도 탭(하·중·상) → 한 번에 1문항(이전·다음). "확인"을 누르면 정답(과 공개된 해설)을 받는다.
// 연습문제 화면(StudentProblems)과 표 셀의 문항 고르기 모달·펼쳐 보기(이슈 110, sheets/problem-dialog)가 같은 규칙으로 쓴다: 워터마크·흐림·캡처 억제·DOM에 현재 1문항이 한 곳에 있다.
//   onPick이 있으면 현재 문항 옆에 "이 문항 고르기"를 둔다(모달). only가 있으면 소단원·난이도·이동 없이 그 문항 하나만 보인다(펼쳐 보기: 공개 문항 목록에서 찾으므로 비공개가 되었으면 못 찾는다).
// 문항 목록은 API로 받아 두고 DOM에는 현재 문항 하나만 그린다. 모든 화면 요소는 데이터를 받은 뒤에야 생기므로 서버 렌더에는 컨트롤이 없다(하이드레이션 전 입력 문제가 없다).
// 어느 문항을 봤는지는 서버에 써 보내지 않는다(ADR 0029).
// 인쇄하면 화면 전체가 사라진다(print:hidden).

export type BrowserProps = {
  courseId: string;
  student: WatermarkStudent;
  /** 있으면 "포트폴리오에 담기" 버튼을 보인다(연습문제 화면, ADR 0037). */
  studentId?: string;
  /** 이 문항 하나만 보여 준다(소단원 선택·난이도 탭·이전·다음 없음). 소단원·난이도는 문항 목록을 찾는 위치다. */
  only?: { problemId: string; unitId: string; difficulty: ProblemDifficulty };
  /** 있으면 "이 문항 고르기" 버튼을 보인다(모달). */
  onPick?: (problemId: string) => void;
  /** 연습문제 화면: 1024px 이상에서 소단원 목록과 문항을 두 칸으로 둔다(ADR 0040 6절). 창 안에서는 쓰지 않는다. */
  panes?: boolean;
};
type Selection = { unitId: string; difficulty: ProblemDifficulty };
/** 받아 온 문항 목록과 그 요청 키(`소단원:난이도`): 선택이 바뀐 뒤에 늦게 온 응답·지난 목록을 화면에 쓰지 않으려고 키로 맞춘다. */
type Loaded = { key: string; problems: StudentProblemView[] };

const TAB = "inline-flex min-h-touch min-w-touch items-center justify-center rounded border px-4";
const BTN = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
const BTN_BUSY = `${BTN} aria-disabled:cursor-not-allowed aria-disabled:text-fg-muted`;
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

/** 두 칸의 왼쪽: 대단원별 소단원 목록 */
function UnitList({ units, selectedId, onSelect }: { units: StudentUnitView[]; selectedId: string; onSelect: (unit: StudentUnitView) => void }) {
  return (
    <nav aria-label="소단원 목록">
      {groupByChapter(units).map((group) => (
        <div key={group.chapter} className="mb-4">
          <h2 className="break-words text-head text-fg-muted">{group.chapter}</h2>
          <ul className="mt-2 divide-y divide-line border-y border-line">
            {group.units.map((u) => {
              const selected = u.id === selectedId;
              return (
                <li key={u.id}>
                  <button
                    type="button"
                    data-selected={selected || undefined}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onSelect(u)}
                    className={`flex min-h-touch w-full items-center break-words px-3 py-2 text-left hover:bg-accent-soft focus-visible:-outline-offset-2 ${selected ? "bg-accent-soft font-semibold" : ""}`}
                  >
                    <span className="min-w-0 break-words">
                      {u.section} {u.title}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function ProblemBrowser({ courseId, student, studentId, only, onPick, panes = false }: BrowserProps) {
  const portfolio = usePortfolioAdder(courseId, studentId);
  const { obscured } = useCaptureGuards();
  const [units, setUnits] = useState<StudentUnitView[] | null>(null);
  const [unitsError, setUnitsError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(only ? { unitId: only.unitId, difficulty: only.difficulty } : null);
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
    if (only) return; // 한 문항만 보일 때는 소단원 목록이 필요 없다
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
  }, [courseId, reload, only, noteServerClock]);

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

  const listed = loaded && loaded.key === key ? loaded.problems : null;
  const problems = only && listed ? listed.filter((p) => p.id === only.problemId) : listed;
  const current = problems?.[index] ?? null;
  const currentId = current?.id ?? null;
  const answer = currentId ? answers[currentId] : undefined;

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

  const selectUnit = (next: StudentUnitView) => select({ unitId: next.id, difficulty: DIFFICULTIES.find((d) => next.problemCounts[d] > 0) ?? "low" });

  const go = (to: number) => {
    setIndex(to);
    setAnswerError(null);
  };

  const unit = units?.find((u) => u.id === selection?.unitId);
  const shownError = problemsError && problemsError.key === key ? problemsError.message : null;

  // 문항 한 개와 정답·해설(보호 면 안). 모든 모드가 같은 모양이다.
  const panel = problems && current && (
    <div className="mt-4" role="tabpanel">
      <ProtectedSurface student={student} serverOffsetMs={offsetMs} obscured={obscured}>
        <div className="min-h-48 p-4">
          <p className="text-head font-normal text-fg-muted" data-testid="problem-label">
            {only ? `${DIFFICULTY_LABEL[current.difficulty]} 문항` : `${DIFFICULTY_LABEL[current.difficulty]} ${index + 1}번`}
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
        {!only && (
          <>
            <button type="button" className={BTN} disabled={index === 0} onClick={() => go(index - 1)}>
              이전
            </button>
            <span data-testid="problem-counter" className="px-2 text-cell">
              {index + 1} / {problems.length}
            </span>
            <button type="button" className={BTN} disabled={index >= problems.length - 1} onClick={() => go(index + 1)}>
              다음
            </button>
          </>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {portfolio.adder && (
            <button
              type="button"
              className={BTN_BUSY}
              // disabled는 키보드 초점을 떨어뜨린다. 담는 중의 누름은 adder의 잠금이 버린다.
              aria-disabled={portfolio.state!.busy}
              onClick={() => void portfolio.adder!.press({ id: current.id, label: `${DIFFICULTY_LABEL[current.difficulty]} ${index + 1}번` })}
            >
              {portfolio.state!.busy ? "담는 중…" : "포트폴리오에 담기"}
            </button>
          )}
          <button type="button" className={onPick ? BTN : BTN_PRIMARY} disabled={checking || answer !== undefined} onClick={check}>
            {answer ? "확인했습니다" : "확인"}
          </button>
          {onPick && (
            <button type="button" className={BTN_PRIMARY} onClick={() => onPick(current.id)}>
              이 문항 고르기
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // 소단원 하나의 화면: (한 칸이면 고르는 칸) 난이도 탭과 문항
  const detail = units && unit && selection && (
    <>
      {/* 두 칸에서는 왼쪽 목록이 대신한다 */}
      <div className={`flex flex-col gap-1 ${panes ? "lg:hidden" : "mt-6"}`}>
        <label htmlFor="unit-select" className="text-head font-normal text-fg-muted">
          소단원
        </label>
        <select
          id="unit-select"
          value={selection.unitId}
          onChange={(event) => {
            const next = units.find((u) => u.id === event.target.value);
            if (next) selectUnit(next);
          }}
          className="h-touch min-h-touch rounded border border-line-strong bg-bg px-3"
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

      <div role="tablist" aria-label="난이도" className={`mt-4 flex flex-wrap gap-2 ${panes ? "lg:mt-0" : ""}`}>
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

      {panel}
      {/* 안내는 문항·난이도를 넘겨 panel이 다시 만들어져도 남는다(ADR 0037 4절) */}
      {portfolio.adder && <PortfolioStatus courseId={courseId} adder={portfolio.adder} state={portfolio.state!} />}
      {!onPick && current && <AiAskPanel key={current.id} courseId={courseId} problemId={current.id} />}
      {problems && !current && <p className="mt-4 rounded border border-line bg-bg-subtle p-4 text-fg-muted">이 난이도에는 공개된 문항이 없습니다.</p>}
    </>
  );

  if (only) {
    return (
      <div className="print:hidden">
        {shownError && (
          <p role="alert" className="rounded border border-danger p-3 text-danger">
            {shownError}
          </p>
        )}
        {!problems && !shownError && <p className="text-fg-muted">문항을 불러오는 중…</p>}
        {panel}
        {problems && !current && (
          <p role="status" className="rounded border border-line bg-bg-subtle p-4 text-fg-muted">
            이 문항은 지금 볼 수 없습니다. 비공개로 바뀌었거나 지워졌습니다.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="print:hidden">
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

      {units && unit && selection && (panes ? (
        <div className="mt-6">
          <TwoPane narrow="content" selected={selection.unitId} list={<UnitList units={units} selectedId={selection.unitId} onSelect={selectUnit} />}>
            {detail}
          </TwoPane>
        </div>
      ) : (
        detail
      ))}
    </div>
  );
}
