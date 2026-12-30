"use client";

import { LoginEndedNotice } from "@/components/access/login-ended-notice";
import { ProblemBrowser } from "@/components/problems/problem-browser";
import type { WatermarkStudent } from "@/components/protect/watermark";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { useDialogFocus } from "./use-dialog-focus";

// 문항 창(ADR 0022 이슈 110): 연습문제 칸을 눌러 문항을 고르거나(pick), 칸의 문항을 펼쳐 본다(view).
// 둘 다 2단계 문항 화면(ProblemBrowser)을 그대로 쓴다: 워터마크·흐림·캡처 억제·DOM에 현재 1문항·해설은 공개된 난이도만.
// 고르면 부른 쪽이 셀 값 `{id}`를 일반 셀 변경으로 보내고 창을 닫는다.

type Props = {
  title: string;
  courseId: string;
  student: WatermarkStudent;
  /** pick: 소단원·난이도로 찾아 고른다. view: 이 문항 하나만 보여 준다. */
  mode: { kind: "pick"; onPick: (problemId: string) => void } | { kind: "view"; problemId: string; unitId: string; difficulty: ProblemDifficulty };
  onClose: () => void;
};

export function ProblemDialog({ title, courseId, student, mode, onClose }: Props) {
  const { sectionRef, onKeyDown } = useDialogFocus(onClose);
  const only = mode.kind === "view" ? { problemId: mode.problemId, unitId: mode.unitId, difficulty: mode.difficulty } : undefined;
  return (
    <div className="fixed inset-0 z-50 print:hidden" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="문항 창 닫기" className="absolute inset-0 bg-fg/40" onClick={onClose} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-testid="problem-dialog" className="outline-none absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-semibold">{title}</h2>
          <button type="button" onClick={onClose} className="inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft">
            닫기
          </button>
        </div>
        <ProblemBrowser courseId={courseId} student={student} only={only} onPick={mode.kind === "pick" ? mode.onPick : undefined} />
        <LoginEndedNotice inDialog />
      </section>
    </div>
  );
}
