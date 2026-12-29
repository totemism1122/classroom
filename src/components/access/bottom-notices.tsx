"use client";

import { useEffect, useRef } from "react";

// 시간 안내(종료·마감 경고와 닫힘)를 화면 아래에 겹쳐 보인다(이슈 266). 흐름 안의 높이가 없어 나타나고 사라져도 표가 움직이지 않는다.
// 누름은 아래 칸으로 지나가고, 쓰고 있는 칸이 안내에 가리면 그만큼만 올린다. 화상 키보드가 올라오면 그 위에 붙는다.
// 부모(세로 flex)의 맨 끝에 놓인다. 앞의 빈자리는 페이지 끝까지 내렸을 때 안내가 마지막 행을 가리지 않게 한다.

export function BottomNotices({ children }: { children: React.ReactNode }) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const anchor = anchorRef.current;
    const box = boxRef.current;
    if (!anchor || !box) return;
    const vv = window.visualViewport;
    const place = () => (anchor.style.bottom = `${vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0}px`);
    const reveal = () =>
      requestAnimationFrame(() => {
        const cell = document.activeElement?.closest("td");
        if (!cell || box.offsetHeight === 0) return;
        const covered = cell.getBoundingClientRect().bottom - box.getBoundingClientRect().top;
        if (covered > 0) window.scrollBy({ top: covered + 8 });
      });
    const refit = () => {
      place();
      reveal();
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    document.addEventListener("focusin", reveal);
    vv?.addEventListener("resize", refit);
    vv?.addEventListener("scroll", place);
    place();
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", reveal);
      vv?.removeEventListener("resize", refit);
      vv?.removeEventListener("scroll", place);
    };
  }, []);
  return (
    <>
      <div aria-hidden className="order-last h-40" />
      <div ref={anchorRef} className="sticky bottom-0 z-20 order-last h-0">
        <div ref={boxRef} data-testid="bottom-notices" className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2">
          {children}
        </div>
      </div>
    </>
  );
}
