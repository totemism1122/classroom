"use client";

import { useEffect, useState } from "react";
import { deadlineSample } from "@/components/access/use-tab-access";
import { viewAt } from "@/lib/access-clock";
import { formatDeadline, formatRemaining } from "@/lib/format";
import type { StudentAccess } from "@/modules/access/settings";

// "마감 M월 D일 HH:MM · 남은 시간"(ADR 0027 6절). 남은 시간은 서버의 now와 단조 시계의 차이로만 어림한다(기기 시계를 믿지 않는다).
// access 응답이 오기 전에만 서버 화면이 준 값을 쓴다. 응답에 그 과제의 마감이 없으면(탭이 닫힘·마감 지움) 옛 값을 보이지 않되, 표가 움직이지 않게 그 줄의 자리는 남긴다(이슈 266).

type Props = { templateId: string; initialDueAt: string | null; initialPassed: boolean; data: StudentAccess | null; receivedAtMs: number };

export function DeadlineText({ templateId, initialDueAt, initialPassed, data, receivedAtMs }: Props) {
  const at = data ? (data.deadlines[templateId] ?? null) : initialDueAt;
  const sample = data ? deadlineSample(data, templateId, receivedAtMs) : null;
  const [last, setLast] = useState(initialDueAt);
  if (at !== null && at !== last) setLast(at);
  const [mono, setMono] = useState<number | null>(null);
  useEffect(() => {
    if (at === null) return;
    const tick = () => setMono(performance.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [at]);
  if (at === null) {
    return last === null ? null : (
      <span aria-hidden className="invisible text-head font-normal">
        마감 {formatDeadline(last)}
      </span>
    );
  }
  const remaining = sample && mono !== null ? (viewAt(sample, mono).remainingMs ?? 0) : null;
  const passed = sample ? remaining === 0 : initialPassed;
  return (
    <span data-testid="deadline" data-passed={passed} className={`text-head font-normal ${passed ? "text-danger" : "text-fg-muted"}`}>
      마감 {formatDeadline(at)}
      {passed ? " · 마감이 지났습니다" : remaining !== null && ` · 남은 시간 ${formatRemaining(remaining)}`}
    </span>
  );
}
