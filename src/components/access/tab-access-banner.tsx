"use client";

import { useEffect, useState } from "react";
import { viewAt, type TabSample } from "@/lib/access-clock";
import { formatSeoulDateTime } from "@/lib/format";
import type { SaveSnapshot } from "@/modules/sheets/client/autosave";
import type { TabAccess } from "./use-tab-access";

// 표 화면 위의 시간 안내(이슈 145): 종료 1분 전 경고와 시간 외 안내. 남은 시간은 서버 기준 시계로만 센다(src/lib/access-clock.ts).
// 초마다 다시 그리는 것은 이 컴포넌트뿐이다(표 화면은 phase가 바뀔 때만 다시 그려진다).

/** 다음 열림 안내문. 열리는 시각을 모르면(8일 안에 열리지 않음) 시각 없이 안내한다. */
export function opensAtText(opensAtMs: number | null): string {
  return opensAtMs !== null ? `다음에 열리는 시각: ${formatSeoulDateTime(new Date(opensAtMs).toISOString())}` : "선생님이 열어 주시면 이어서 쓸 수 있습니다.";
}

/** 종료·마감 1분 전에 덧붙일 말. 더 쓸 수 없는 기록(제출·채점·다른 학생)이면 null. */
export function closingAdvice(snapshot: SaveSnapshot): string | null {
  if (snapshot.choice) return "그 전에 올리거나 버려 주세요.";
  const { status } = snapshot.entry;
  if (status === "submitted" || status === "graded" || snapshot.state === "locked" || snapshot.state === "session_changed") return null;
  return "쓰고 있는 내용은 자동으로 저장합니다.";
}

function Countdown({ sample }: { sample: TabSample }) {
  const [mono, setMono] = useState(() => performance.now());
  useEffect(() => {
    const timer = setInterval(() => setMono(performance.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((viewAt(sample, mono).remainingMs ?? 0) / 1000);
  return <span data-testid="closing-remaining">{seconds >= 60 ? `${Math.floor(seconds / 60)}분 ${seconds % 60}초` : `${seconds}초`}</span>;
}

/** 종료 1분 전 경고(closing)와 시간 외 안내(closed). 열려 있거나 아직 모르면 아무것도 그리지 않는다. */
export function TabAccessBanner({ label, advice, access, className = "" }: { label: string; advice: string | null; access: TabAccess; className?: string }) {
  if (access.phase === "closing" && access.sample && advice) {
    return (
      <p role="alert" data-testid="closing-warning" className={`rounded border border-warning p-3 text-warning ${className}`}>
        {label} 시간이 <Countdown sample={access.sample} /> 뒤에 끝납니다. {advice}
      </p>
    );
  }
  if (access.phase === "closed") {
    return (
      <p role="status" data-testid="closed-banner" className={`rounded border border-line bg-bg-subtle p-3 text-fg-muted ${className}`}>
        지금은 {label}을(를) 작성할 수 있는 시간이 아닙니다. 쓴 내용은 저장했거나 이 기기에 보관했습니다. {opensAtText(access.opensAtMs)}
      </p>
    );
  }
  return null;
}
