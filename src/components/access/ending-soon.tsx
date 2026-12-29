"use client";

import { useEffect, useState } from "react";
import { endingSoonMs, type TabSample } from "@/lib/access-clock";
import { formatRemaining } from "@/lib/format";

// 종료 5분 전의 조용한 남은 시간 안내(이슈 256). 표와 「제출」이 움직이지 않게 머리글의 종류 이름 줄 안에 덧붙인다.
// 화면 읽기에는 초가 없는 고정 문장을 한 번만 알린다(보이는 숫자는 알림 영역이 아니다). 초마다 다시 그리는 것은 이 컴포넌트뿐이다.

export function EndingSoon({ samples }: { samples: readonly (TabSample | null)[] }) {
  const [mono, setMono] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setMono(performance.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = mono === null ? null : endingSoonMs(samples, mono);
  return (
    <>
      {remaining !== null && (
        <span data-testid="ending-soon" className="font-semibold text-warning">
          {" · "}
          {formatRemaining(remaining)} 남음
        </span>
      )}
      <span role="status" data-testid="ending-soon-status" className="sr-only">
        {remaining !== null && "곧 끝납니다. 남은 시간이 5분 이내입니다."}
      </span>
    </>
  );
}
