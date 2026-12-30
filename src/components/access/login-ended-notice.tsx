"use client";

import { useEffect, useSyncExternalStore } from "react";

// 시간 확인이 401을 받으면(세션 끝남) 학생 화면이 알린다(이슈 282). 화면을 스스로 옮기지는 않는다(쓰던 화면·진행 중인 이동을 끊지 않는다).
// 흐름 안에 놓여 「제출」 같은 것을 덮지 않고, 내려 읽는 중에는 머리줄 아래에 붙는다. 창은 화면을 덮으므로 창마다 끝에 하나 더 둔다(inDialog).
// 다른 탭에서 다시 로그인해도 풀리지 않는다: 시간 확인이 멈춰 있어 새로 고쳐야 한다.

let ended = false;
const listeners = new Set<() => void>();
function setEnded(next: boolean) {
  ended = next;
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const announceLoginEnded = () => setEnded(true);

export function LoginEndedNotice({ inDialog = false }: { inDialog?: boolean }) {
  const shown = useSyncExternalStore(subscribe, () => ended, () => false);
  // 강좌 화면을 벗어나면 지운다(다시 들어온 화면은 새로 확인한다). 창 안의 것은 창이 닫혀도 지우지 않는다.
  useEffect(() => (inDialog ? undefined : () => setEnded(false)), [inDialog]);
  if (!shown) return null;
  return (
    <div role="alert" data-testid="login-ended" className={`sticky z-40 flex shrink-0 flex-wrap items-center justify-center gap-3 rounded border border-warning bg-bg p-3 text-warning shadow-lg print:hidden ${inDialog ? "bottom-0" : "top-12"}`}>
      <p>로그인이 끝났습니다. 다시 로그인해 주세요. 표에 쓰던 글은 이 기기에 남아 있습니다.</p>
      {/* 전체 이동: 서버 가드와 이 기기 기억(자동 로그인)을 다시 거친다 */}
      <a href="/login" className="inline-flex min-h-touch items-center rounded border border-line-strong px-4 font-semibold text-fg hover:bg-accent-soft">
        로그인 화면으로
      </a>
    </div>
  );
}
