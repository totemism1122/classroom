"use client";

import { useEffect, useState } from "react";
import { deadlineSample } from "@/components/access/use-tab-access";
import { viewAt } from "@/lib/access-clock";
import { formatDeadline, formatRemaining } from "@/lib/format";
import type { StudentAccess } from "@/modules/access/settings";

// "마감 M월 D일 HH:MM · 남은 시간"(ADR 0027 6절). 남은 시간은 서버의 now와 단조 시계의 차이로만 어림한다(기기 시계를 믿지 않는다).
// access 응답이 없거나 그 과제의 마감이 빠져 있으면(탭이 닫힘) 서버 화면이 준 값만 보인다.

type Props = { templateId: string; initialDueAt: string | null; initialPassed: boolean; data: StudentAccess | null; receivedAtMs: number };

export function DeadlineText({ templateId, initialDueAt, initialPassed, data, receivedAtMs }: Props) {
  // 탭이 열려 있다고 답한 응답에 없으면 마감이 지워진 것이다.
  const at = data && data.tabs.assessment.open ? (data.deadlines[templateId] ?? null) : initialDueAt;
  const sample = data ? deadlineSample(data, templateId, receivedAtMs) : null;
  const [mono, setMono] = useState<number | null>(null);
  useEffect(() => {
    if (at === null) return;
    const tick = () => setMono(performance.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [at]);
  if (at === null) return null;
  const remaining = sample && mono !== null ? (viewAt(sample, mono).remainingMs ?? 0) : null;
  const passed = sample ? remaining === 0 : initialPassed;
  return (
    <span data-testid="deadline" data-passed={passed} className={`text-head font-normal ${passed ? "text-danger" : "text-fg-muted"}`}>
      마감 {formatDeadline(at)}
      {passed ? " · 마감이 지났습니다" : remaining !== null && ` · 남은 시간 ${formatRemaining(remaining)}`}
    </span>
  );
}
