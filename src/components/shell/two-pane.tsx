"use client";

import { useLayoutEffect, useRef } from "react";

// 목록|내용 두 칸(ADR 0040 3절). 1024px(lg) 이상에서 왼쪽 목록 320px, 그보다 좁으면 한 칸이다. 나누는 것은 CSS뿐이라 서버와 브라우저가 같은 화면을 그린다.
// 목록은 첫 줄(48px) 아래에 붙어 따로 스크롤하고 인쇄할 때 숨는다. 높이는 페이지를 밀기 전(둘째 줄과 여백 아래)에도 끝이 보이게 잡는다.

type Props = {
  /** null이면 목록 칸을 빼고 한 칸으로 그린다 */
  list: React.ReactNode;
  /** 없으면(false·null) 목록만 한 칸으로 그린다 */
  children: React.ReactNode;
  /** 한 칸일 때 보이는 것: 목록만, 내용만, 또는 내용이 먼저이고 목록이 아래(홈) */
  narrow: "list" | "content" | "content-first";
  /** 고른 항목(data-selected)이 바뀌었음을 알리는 값. 목록의 보이는 자리로 옮긴다. */
  selected?: string;
  /** 있으면 같은 목록의 화면을 옮겨 다녀도 내려 본 자리를 지킨다 */
  scrollKey?: string;
};

/** 목록마다 마지막으로 내려 본 자리(탭 안에서만) */
const scrolled = new Map<string, number>();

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

export function TwoPane({ list, children, narrow, selected, scrollKey }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const hasList = list !== null;
  const hasContent = Boolean(children);

  // 붙일 때, 고른 것이 바뀔 때, 숨어 있던 목록이 보이게 될 때만 맞춘다(창 높이만 바뀌면 보던 자리를 둔다).
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    let shown = false;
    const place = () => {
      const visible = element.clientHeight > 0;
      if (visible && !shown) {
        element.scrollTop = (scrollKey && scrolled.get(scrollKey)) || element.scrollTop;
        revealSelected(element);
      }
      shown = visible;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [selected, scrollKey, hasList]);

  const contentFirst = narrow === "content-first";
  const listColumn = hasList && (
    <div
      ref={box}
      data-list-column
      onScroll={(event) => scrollKey && scrolled.set(scrollKey, event.currentTarget.scrollTop)}
      className={`min-w-0 print:hidden ${
        hasContent ? "lg:sticky lg:top-12 lg:max-h-[calc(100dvh-7.5rem)] lg:w-pane-list lg:shrink-0 lg:self-start lg:overflow-y-auto lg:pr-2" : "lg:flex-1"
      } ${narrow === "content" ? "hidden lg:block" : ""} ${contentFirst ? "mt-6 lg:order-first lg:mt-0" : ""}`}
    >
      {list}
    </div>
  );
  return (
    <div className="lg:flex lg:gap-6">
      {!contentFirst && listColumn}
      {/* 한 칸에서 목록만 보이는 화면도 인쇄하면 내용이 찍힌다(목록은 인쇄에서 숨는다) */}
      {hasContent && <div className={`min-w-0 lg:flex-1 ${narrow === "list" ? "hidden lg:block print:block" : ""}`}>{children}</div>}
      {contentFirst && listColumn}
    </div>
  );
}
