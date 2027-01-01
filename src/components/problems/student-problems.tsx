"use client";

import { ProblemBrowser } from "@/components/problems/problem-browser";
import type { WatermarkStudent } from "@/components/protect/watermark";

// 학생 연습문제 화면(이슈 #54, ADR 0018 2·6절): 제목과 안내 아래에 문항 보기(ProblemBrowser)를 둔다. 인쇄하면 화면 전체가 사라진다(print:hidden).

type Props = { courseId: string; studentId: string; student: WatermarkStudent };

export function StudentProblems({ courseId, studentId, student }: Props) {
  return (
    <div className="print:hidden">
      <h1 className="text-2xl font-semibold">연습문제</h1>
      <p className="mt-2 text-fg-muted">연습문제는 학습용이며 평가 문항과 다릅니다. 화면은 복사·저장·인쇄할 수 없고, 화면 위에 내 번호와 시각이 표시됩니다.</p>
      <ProblemBrowser courseId={courseId} studentId={studentId} student={student} panes />
    </div>
  );
}
