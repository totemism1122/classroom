"use client";

import { useLayoutEffect, useRef } from "react";

// 목록|내용 두 칸(ADR 0040 3절). 1024px(lg) 이상에서 왼쪽 목록 320px, 그보다 좁으면 한 칸이다. 나누는 것은 CSS뿐이라 서버와 브라우저가 같은 화면을 그린다.
// 목록은 첫 줄(48px) 아래에 붙어 따로 스크롤하고 인쇄할 때 숨는다. 높이는 페이지를 밀기 전(둘째 줄과 여백 아래)에도 끝이 보이게 잡는다.

type Props = {
  list: React.ReactNode;
  children: React.ReactNode;
  /** 한 칸일 때 보이는 것: 목록만, 내용만, 또는 내용이 먼저이고 목록이 아래(홈) */
  narrow: "list" | "content" | "content-first";
  /** 고른 항목(data-selected)이 바뀌었음을 알리는 값. 목록의 보이는 자리로 옮긴다. */
  selected?: string;
};

/** 고른 항목을 목록의 보이는 자리로 옮긴다. 페이지는 밀지 않는다. */
function revealSelected(box: HTMLElement) {
  const item = box.querySelector("[data-selected]");
  if (!item) return;
  const view = box.getBoundingClientRect();
  const row = item.getBoundingClientRect();
  const bottom = Math.min(view.bottom, window.innerHeight);
  if (row.bottom > bottom) box.scrollTop += Math.ceil(row.bottom - bottom);
  else if (row.top < view.top) box.scrollTop -= Math.ceil(view.top - row.top);
}

export function TwoPane({ list, children, narrow, selected }: Props) {
  const box = useRef<HTMLDivElement>(null);

  // 붙일 때, 고른 것이 바뀔 때, 숨어 있던 목록이 보이게 될 때(ResizeObserver) 맞춘다.
  useLayoutEffect(() => {
    const element = box.current!;
    const observer = new ResizeObserver(() => revealSelected(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, [selected]);

  const contentFirst = narrow === "content-first";
  const listColumn = (
    <div
      ref={box}
      className={`min-w-0 lg:sticky lg:top-12 lg:max-h-[calc(100dvh-7.5rem)] lg:w-pane-list lg:shrink-0 lg:self-start lg:overflow-y-auto lg:pr-2 print:hidden ${
        narrow === "content" ? "hidden lg:block" : ""
      } ${contentFirst ? "mt-6 lg:order-first lg:mt-0" : ""}`}
    >
      {list}
    </div>
  );
  return (
    <div className="lg:flex lg:gap-6">
      {!contentFirst && listColumn}
      <div className={`min-w-0 lg:flex-1 ${narrow === "list" ? "hidden lg:block" : ""}`}>{children}</div>
      {contentFirst && listColumn}
    </div>
  );
}
