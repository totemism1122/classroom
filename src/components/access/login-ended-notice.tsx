"use client";

import { useSyncExternalStore } from "react";

// 시간 확인이 401을 받으면(세션 끝남) 학생 화면이 알린다(이슈 282). 화면을 스스로 옮기지는 않는다(쓰던 화면·진행 중인 이동을 끊지 않는다).
// 화면에서는 다른 시간 안내와 함께 아래에 겹쳐 뜬다(BottomNotices). 창은 화면을 덮으므로 창마다 끝에 짧은 것을 하나 더 둔다(inDialog).
// 다른 탭에서 다시 로그인해도 풀리지 않는다: 시간 확인이 멈춰 있어 새로 고쳐야 한다.

let ended = false;
let claimed = 0; // 안내를 놓을 자리(BottomNotices)를 스스로 둔 화면의 수
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const useStore = (get: () => boolean) => useSyncExternalStore(subscribe, get, () => false);

export function announceLoginEnded() {
  ended = true;
  emit();
}
/** 강좌 화면을 벗어나면 지운다(다시 들어온 화면은 새로 확인한다). */
export function resetLoginEnded() {
  ended = false;
  emit();
}
export function claimNoticePlace() {
  claimed += 1;
  emit();
  return () => {
    claimed -= 1;
    emit();
  };
}
/** 세션이 끝났는데 안내를 놓을 자리를 둔 화면이 없다(레이아웃이 자리를 만든다). */
export const useLoginEndedUnplaced = () => useStore(() => ended && claimed === 0);

export function LoginEndedNotice({ inDialog = false }: { inDialog?: boolean }) {
  const shown = useStore(() => ended);
  if (!shown) return null;
  // 창 안은 화상 키보드가 올라오면 자리가 좁다: 한 줄로 줄인다.
  return (
    <div role="alert" data-testid="login-ended" className={`flex shrink-0 flex-wrap items-center justify-center rounded border border-warning bg-bg text-warning shadow-lg print:hidden ${inDialog ? "sticky bottom-0 gap-2 px-2 py-1" : "gap-3 p-3"}`}>
      <p>{inDialog ? "로그인이 끝났습니다." : "로그인이 끝났습니다. 다시 로그인해 주세요. 표에 쓰던 글은 이 기기에 남아 있습니다."}</p>
      {/* 전체 이동: 서버 가드와 이 기기 기억(자동 로그인)을 다시 거친다 */}
      <a href="/login" className="inline-flex min-h-touch items-center rounded border border-line-strong px-4 font-semibold text-fg hover:bg-accent-soft">
        {inDialog ? "다시 로그인" : "로그인 화면으로"}
      </a>
    </div>
  );
}
