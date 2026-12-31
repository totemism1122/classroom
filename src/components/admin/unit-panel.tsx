"use client";

import { MathLine } from "@/components/ai/math-text";
import { ArrowDown, ArrowUp, FileSpreadsheet, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { deleteRequest, patchJson, putJson } from "@/lib/api-client";
import { DIFFICULTIES, DIFFICULTY_LABEL } from "@/lib/difficulty";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { ProblemSummary } from "@/modules/problems/problems";
import type { UnitView } from "@/modules/problems/units";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./units-panel";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 소단원 화면(이슈 #52, ADR 0018): 장·절·제목, 난이도별 해설 공개, 문항 목록(공개·순서·삭제)과 문항 편집기로 가는 길.
// 문항 목록은 렌더하지 않은 요약(앞 80자)이다. 순서는 난이도 묶음 단위로 PUT …/problems/order에 전체 id 배열을 보낸다.

type Props = { course: CourseHeader; unit: UnitView; initialProblems: ProblemSummary[] };
type Pending = { kind: "problem"; problem: ProblemSummary; number: number } | { kind: "unit" } | null;

const LEAVE_MESSAGE = "저장하지 않은 소단원 이름 변경이 있습니다. 떠날까요?";

export function UnitPanel({ course, unit: initialUnit, initialProblems }: Props) {
  const router = useRouter();
  const [unit, setUnit] = useState(initialUnit);
  const [fields, setFields] = useState({ chapter: initialUnit.chapter, section: initialUnit.section, title: initialUnit.title });
  const [problems, setProblems] = useState(initialProblems);
  const [seenProblems, setSeenProblems] = useState(initialProblems);
  if (initialProblems !== seenProblems) {
    // router.refresh()가 서버에서 새로 읽어 온 목록(순서 변경이 409였을 때)을 화면 상태에 반영한다
    setSeenProblems(initialProblems);
    setProblems(initialProblems);
  }
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const hydrated = useHydrated(); // 입력과 버튼은 하이드레이션이 끝나야 쓸 수 있다(이슈 #24)

  const unitUrl = `/api/admin/courses/${course.id}/units/${unit.id}`;
  const pageUrl = `/admin/courses/${course.id}/units/${unit.id}`;
  const locked = course.readOnly || busy || !hydrated;
  const dirty = fields.chapter !== unit.chapter || fields.section !== unit.section || fields.title !== unit.title;
  useLeaveGuard(dirty ? LEAVE_MESSAGE : null);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  const saveFields = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await patchJson<{ unit: UnitView }>(unitUrl, fields);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "저장하지 못했습니다. 다시 시도해 주세요.");
    setUnit(result.data.unit);
    setFields({ chapter: result.data.unit.chapter, section: result.data.unit.section, title: result.data.unit.title });
    ok("소단원을 저장했습니다.");
  };

  const toggleSolution = async (difficulty: ProblemDifficulty, visible: boolean) => {
    const key = { low: "solutionVisibleLow", mid: "solutionVisibleMid", high: "solutionVisibleHigh" }[difficulty];
    setBusy(true);
    const result = await patchJson<{ unit: UnitView }>(unitUrl, { [key]: visible });
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "해설 공개를 바꾸지 못했습니다. 다시 시도해 주세요.");
    setUnit((current) => ({ ...current, solutionVisible: result.data.unit.solutionVisible }));
    ok(`${DIFFICULTY_LABEL[difficulty]} 난이도 해설을 ${visible ? "공개" : "비공개"}로 바꿨습니다.`);
  };

  const togglePublished = async (problem: ProblemSummary, number: number) => {
    setBusy(true);
    const result = await patchJson(`${unitUrl}/problems/${problem.id}`, { published: !problem.published });
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "공개 여부를 바꾸지 못했습니다. 다시 시도해 주세요.");
    setProblems((rows) => rows.map((p) => (p.id === problem.id ? { ...p, published: !p.published } : p)));
    ok(`${DIFFICULTY_LABEL[problem.difficulty]} ${number}번을 ${problem.published ? "비공개" : "공개"}로 바꿨습니다.`);
  };

  const move = async (difficulty: ProblemDifficulty, index: number, by: -1 | 1) => {
    const group = problems.filter((p) => p.difficulty === difficulty);
    [group[index], group[index + by]] = [group[index + by], group[index]];
    setBusy(true);
    const result = await putJson(`${unitUrl}/problems/order`, { difficulty, ids: group.map((p) => p.id) });
    if (result.ok) setProblems(DIFFICULTIES.flatMap((d) => (d === difficulty ? group : problems.filter((p) => p.difficulty === d))));
    else {
      fail(result.message ?? "순서를 바꾸지 못했습니다. 다시 시도해 주세요.");
      if (result.status === 409) router.refresh(); // 그 사이 문항이 바뀌었다: 목록을 다시 읽는다
    }
    setBusy(false);
  };

  const confirmDelete = async () => {
    if (!pending) return;
    setBusy(true);
    if (pending.kind === "problem") {
      const { problem, number } = pending;
      const result = await deleteRequest(`${unitUrl}/problems/${problem.id}`);
      if (result.ok) {
        setProblems((rows) => rows.filter((p) => p.id !== problem.id));
        ok(`${DIFFICULTY_LABEL[problem.difficulty]} ${number}번 문항을 지웠습니다.`);
      } else fail(result.message ?? "문항을 지우지 못했습니다. 다시 시도해 주세요.");
    } else {
      const result = await deleteRequest(unitUrl);
      if (result.ok) {
        router.push(`/admin/courses/${course.id}/units`);
      } else fail(result.message ?? "소단원을 지우지 못했습니다. 다시 시도해 주세요.");
    }
    setBusy(false);
    setPending(null);
  };

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href={`/admin/courses/${course.id}/units`} className="inline-flex min-h-touch items-center text-accent underline">
          소단원 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">
        {unit.section} {unit.title}
      </h1>
      <p className="mt-1 text-fg-muted">
        {course.label} · {unit.chapter}
      </p>

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 소단원과 문항을 고칠 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <section aria-labelledby="unit-edit-heading" className={CARD}>
          <h2 id="unit-edit-heading" className="text-xl font-semibold">
            소단원 정보
          </h2>
          <form onSubmit={saveFields} aria-labelledby="unit-edit-heading" className="mt-3 flex flex-col gap-3">
            <fieldset disabled={locked} className="contents">
              <label className="flex flex-col gap-1">
                <span className={LABEL}>대단원</span>
                <input required maxLength={100} value={fields.chapter} onChange={(e) => setFields({ ...fields, chapter: e.target.value })} className={INPUT} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>소단원 표기 (예: 1-2)</span>
                <input required maxLength={20} value={fields.section} onChange={(e) => setFields({ ...fields, section: e.target.value })} className={INPUT} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>소단원 제목</span>
                <input required maxLength={100} value={fields.title} onChange={(e) => setFields({ ...fields, title: e.target.value })} className={INPUT} />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={!dirty} className={BTN_PRIMARY}>
                  저장
                </button>
                <button type="button" onClick={() => setPending({ kind: "unit" })} className={BTN}>
                  <Trash2 aria-hidden className="size-5" />
                  소단원 삭제
                </button>
              </div>
            </fieldset>
          </form>
        </section>

        <section aria-labelledby="solution-heading" className={CARD}>
          <h2 id="solution-heading" className="text-xl font-semibold">
            난이도별 해설 공개
          </h2>
          <p className="mt-1 text-fg-muted">켜 둔 난이도는 학생이 &quot;확인&quot;을 누르면 정답과 함께 해설도 봅니다. 꺼 두면 해설은 학생에게 전해지지 않습니다.</p>
          <fieldset disabled={locked} className="mt-3 flex flex-col">
            <legend className="sr-only">난이도별 해설 공개</legend>
            {DIFFICULTIES.map((difficulty) => (
              <label key={difficulty} className="flex min-h-touch items-center gap-3">
                <input type="checkbox" checked={unit.solutionVisible[difficulty]} onChange={(e) => void toggleSolution(difficulty, e.target.checked)} className="size-5" />
                {DIFFICULTY_LABEL[difficulty]} 난이도 해설 공개
              </label>
            ))}
          </fieldset>
          {!course.readOnly && (
            <p className="mt-4">
              <GuardedLink href={`${pageUrl}/import`} className={BTN}>
                <FileSpreadsheet aria-hidden className="size-5" />
                xlsx로 일괄 등록
              </GuardedLink>
            </p>
          )}
        </section>
      </div>

      {DIFFICULTIES.map((difficulty) => {
        const group = problems.filter((p) => p.difficulty === difficulty);
        const label = DIFFICULTY_LABEL[difficulty];
        return (
          <section key={difficulty} aria-labelledby={`problems-${difficulty}`} className="mt-8">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id={`problems-${difficulty}`} className="text-xl font-semibold">
                {label} 문항 {group.length}개
              </h2>
              {course.readOnly ? null : (
                <GuardedLink href={`${pageUrl}/problems/new?difficulty=${difficulty}`} aria-label={`${label} 문항 추가`} className={BTN_PRIMARY}>
                  <Plus aria-hidden className="size-5" />
                  {label} 문항 추가
                </GuardedLink>
              )}
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse text-cell">
                <caption className="sr-only">{label} 문항</caption>
                <thead>
                  <tr>
                    <th scope="col" className={TH}>번호</th>
                    <th scope="col" className={TH}>본문</th>
                    <th scope="col" className={TH}>공개</th>
                    <th scope="col" className={TH}>작업</th>
                  </tr>
                </thead>
                <tbody>
                  {group.length === 0 && (
                    <tr>
                      <td colSpan={4} className={`${TD} text-fg-muted`}>
                        {label} 문항이 없습니다.
                      </td>
                    </tr>
                  )}
                  {group.map((problem, index) => {
                    const name = `${label} ${index + 1}번`;
                    return (
                      <tr key={problem.id} data-testid="problem-row">
                        <td className={`${TD} font-mono`}>{index + 1}</td>
                        <td className={`${TD} max-w-md break-words`}>
                          <div className="max-h-32 overflow-hidden">
                            <MathLine text={problem.excerpt} />
                          </div>
                        </td>
                        <td className={TD}>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={problem.published}
                            aria-label={`${name} 공개`}
                            disabled={locked}
                            onClick={() => void togglePublished(problem, index + 1)}
                            className={BTN}
                          >
                            {problem.published ? "공개" : "비공개"}
                          </button>
                        </td>
                        <td className={TD}>
                          <div className="flex flex-wrap gap-2">
                            <GuardedLink href={`${pageUrl}/problems/${problem.id}`} aria-label={`${name} 수정`} className={BTN}>
                              <Pencil aria-hidden className="size-5" />
                              수정
                            </GuardedLink>
                            <button type="button" disabled={locked || index === 0} onClick={() => void move(difficulty, index, -1)} className={BTN} aria-label={`${name} 위로`}>
                              <ArrowUp aria-hidden className="size-5" />
                              위로
                            </button>
                            <button type="button" disabled={locked || index === group.length - 1} onClick={() => void move(difficulty, index, 1)} className={BTN} aria-label={`${name} 아래로`}>
                              <ArrowDown aria-hidden className="size-5" />
                              아래로
                            </button>
                            <button type="button" disabled={locked} onClick={() => setPending({ kind: "problem", problem, number: index + 1 })} className={BTN} aria-label={`${name} 삭제`}>
                              <Trash2 aria-hidden className="size-5" />
                              삭제
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}

      <ConfirmDialog
        open={pending?.kind === "problem"}
        title={pending?.kind === "problem" ? `${DIFFICULTY_LABEL[pending.problem.difficulty]} ${pending.number}번 문항을 지울까요?` : ""}
        confirmLabel="삭제"
        danger
        pending={busy}
        onConfirm={confirmDelete}
        onCancel={() => setPending(null)}
      >
        <p>문항이 지워지고, 되돌릴 수 없습니다.</p>
      </ConfirmDialog>

      <ConfirmDialog open={pending?.kind === "unit"} title="소단원을 지울까요?" confirmLabel="삭제" danger pending={busy} onConfirm={confirmDelete} onCancel={() => setPending(null)}>
        <p>문항이 남아 있는 소단원은 지울 수 없습니다. 문항을 먼저 지워 주세요.</p>
      </ConfirmDialog>
    </>
  );
}
