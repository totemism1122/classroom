"use client";

import { useEffect, useState } from "react";

// 시간 확인이 401을 받으면(세션 끝남) 학생 화면이 알린다(이슈 282). 화면을 스스로 옮기지는 않는다(쓰던 화면·진행 중인 이동을 끊지 않는다).
// 겹쳐 떠서 표를 밀지 않는다.

export const LOGIN_ENDED_EVENT = "classroom:login-ended";

export function LoginEndedNotice() {
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const show = () => setEnded(true);
    window.addEventListener(LOGIN_ENDED_EVENT, show);
    return () => window.removeEventListener(LOGIN_ENDED_EVENT, show);
  }, []);
  if (!ended) return null;
  return (
    <div role="alert" data-testid="login-ended" className="fixed inset-x-0 top-0 z-40 flex flex-wrap items-center justify-center gap-3 border-b border-warning bg-bg p-3 text-warning shadow-lg">
      <p>로그인이 끝났습니다. 다시 로그인해 주세요. 쓰던 글이 있으면 이 기기에 남아 있습니다.</p>
      {/* 전체 이동: 서버 가드와 이 기기 기억(자동 로그인)을 다시 거친다 */}
      <a href="/login" className="inline-flex min-h-touch items-center rounded border border-line-strong px-4 font-semibold text-fg hover:bg-accent-soft">
        로그인 화면으로
      </a>
    </div>
  );
}
