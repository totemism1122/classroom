"use client";

import { useEffect, useRef } from "react";
import { claimNoticePlace, LoginEndedNotice, resetLoginEnded, useLoginEndedUnplaced } from "./login-ended-notice";

// 시간 안내(종료·마감 경고와 닫힘, 로그인 끝남)를 화면 아래에 겹쳐 보인다(이슈 266). 흐름 안의 높이가 없어 나타나고 사라져도 표가 움직이지 않는다.
// 안내를 눌러도 밑에 숨은 칸은 눌리지 않고, 쓰고 있는 칸이나 버튼이 안내에 가리면 그만큼만 올린다. 화상 키보드가 올라오면 그 위에 붙는다.
// 쓰기 칸(data-write-pane, ADR 0040 7절) 안의 초점은 따라가지 않는다: 페이지만 밀린다.
// 부모(세로 flex)의 맨 끝에 놓인다. 초점을 따라가는 범위는 data-notice-scope가 있으면 거기까지다(표와 쓰기 칸이 나란한 화면). 앞의 빈자리는 페이지 끝까지 내렸을 때 안내가 마지막 행과 「행 추가」를 가리지 않게 한다.

export function BottomNotices({ children, forPage = false }: { children?: React.ReactNode; forPage?: boolean }) {
  useEffect(() => (forPage ? undefined : claimNoticePlace()), [forPage]);
  const spacerRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const spacer = spacerRef.current;
    const anchor = anchorRef.current;
    const box = boxRef.current;
    if (!spacer || !anchor || !box) return;
    const vv = window.visualViewport;
    const place = () => {
      const keyboard = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      anchor.style.bottom = `${keyboard}px`;
      spacer.style.height = `calc(max(10rem, ${box.offsetHeight}px) + ${keyboard}px)`;
    };
    const reveal = () =>
      requestAnimationFrame(() => {
        // 눌러서 생긴 초점(표를 감싼 상자, 버튼, 확인란)은 따라가지 않는다: 표가 튀고 첫 누름이 사라진다. 날짜 칸은 iPad에서 눌러도 :focus-visible이 아니라 따로 적는다. 창(dialog) 안의 초점은 화면을 따라 움직이지 않으니 뺀다
        const focused = document.activeElement;
        const scope = anchor.closest("[data-notice-scope]") ?? anchor.parentElement;
        if (!focused?.matches(':focus-visible, input[type="date"]') || !scope?.contains(focused) || focused.closest('[role="dialog"], [data-write-pane]') || box.offsetHeight === 0) return;
        const covered = (focused.closest("td") ?? focused).getBoundingClientRect().bottom - box.getBoundingClientRect().top;
        if (covered > 0) window.scrollBy({ top: covered + 8 });
      });
    const refit = () => {
      place();
      reveal();
    };
    const observer = new ResizeObserver(refit);
    observer.observe(box);
    // WebKit은 날짜 칸을 눌렀을 때 focusin을 내지 않는다. focus를 잡는 단계에서 듣는다.
    document.addEventListener("focus", reveal, true);
    vv?.addEventListener("resize", refit);
    vv?.addEventListener("scroll", place);
    place();
    return () => {
      observer.disconnect();
      document.removeEventListener("focus", reveal, true);
      vv?.removeEventListener("resize", refit);
      vv?.removeEventListener("scroll", place);
    };
  }, []);
  return (
    <>
      <div ref={spacerRef} aria-hidden className="order-last mt-auto h-40" />
      <div ref={anchorRef} className="sticky bottom-0 z-20 order-last h-0">
        <div ref={boxRef} data-testid="bottom-notices" className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 *:pointer-events-auto">
          <LoginEndedNotice />
          {children}
        </div>
      </div>
    </>
  );
}

/** 강좌 레이아웃의 자리: 화면이 BottomNotices를 두지 않았을 때 같은 자리에 로그인 끝남 안내를 겹쳐 보인다. */
export function PageLoginEnded() {
  const unplaced = useLoginEndedUnplaced();
  useEffect(() => resetLoginEnded, []);
  return unplaced ? <BottomNotices forPage /> : null;
}
