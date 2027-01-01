// 아이패드 화상 키보드가 올라오면 보이는 영역(visual viewport)이 줄고 가려진 셀은 보이지 않는다.
// 활성 셀을 그리드의 머리글 바로 아래로, 그리드를 보이는 영역의 위쪽으로 올리는 계산(순수 함수)과 그것을 적용하는 함수.

export type VerticalBox = { top: number; bottom: number };

/** 그리드 안에서 얼마나 더 스크롤하면 셀이 머리글 바로 아래에 오는가(양수면 아래로). */
export const innerScrollDelta = (cell: VerticalBox, container: VerticalBox, headerHeight: number): number => cell.top - (container.top + headerHeight);

/** 페이지를 얼마나 스크롤하면 그리드 윗변이 보이는 영역의 윗변(+여백)에 오는가. 이미 거기서 위쪽에 가깝게 보이면 0. */
export function pageScrollDelta(container: VerticalBox, visible: { top: number; height: number }, margin = 8): number {
  const target = visible.top + margin;
  const bottom = visible.top + visible.height;
  const inView = container.top >= visible.top && container.top < bottom - 120;
  return inView ? 0 : container.top - target;
}

/** 보이는 영역에 맞춘 그리드 최대 높이(머리글·아래 버튼 여유를 둔다). */
export const gridMaxHeight = (visibleHeight: number, gridTopInVisible: number): number => Math.max(240, Math.floor(visibleHeight - Math.max(gridTopInVisible, 0) - 24));

/** 쓰기 칸의 최대 높이: 칸의 윗변(첫 줄 아래)부터 보이는 영역의 아랫변까지. 아래 여백은 페이지 끝의 본문 여백이라 끝까지 밀어도 윗변이 첫 줄에 가리지 않는다. */
export function paneMaxHeight(paneTop: number, visible: { top: number; height: number }, barBottom: number, margin = 24): number {
  return Math.max(240, Math.floor(visible.top + visible.height - Math.max(paneTop, barBottom, visible.top) - margin));
}

/** 화상 키보드가 올라왔는가. iPadOS는 그동안 innerHeight가 출렁여 clientHeight와 견준다. 두 손가락 확대(scale)는 키보드가 아니다. */
export const keyboardUp = (visible: { height: number; scale: number }, layoutHeight: number): boolean => visible.height * visible.scale < layoutHeight - 120;

/**
 * 키보드가 올라온 동안 화면에 고정하는(position: fixed) 쓰기 칸의 자리. fixed의 좌표는 offsetTop이 보이는 영역의 윗변이다.
 * iPadOS의 client 좌표(getBoundingClientRect)는 기준이 달라 섞어 쓰지 않는다.
 */
export function floatingPane(visible: { offsetTop: number; height: number }, barHeight: number): { top: number; maxHeight: number } {
  const top = Math.max(visible.offsetTop, barHeight);
  return { top, maxHeight: paneMaxHeight(top, { top: visible.offsetTop, height: visible.height }, 0) };
}

/** 입력한 셀(el)을 그리드(container) 안에서 머리글 아래로 올리고, 그리드를 보이는 영역 위쪽으로 가져온다. */
export function placeActiveCell(el: HTMLElement, container: HTMLElement): void {
  const vv = window.visualViewport;
  const visible = { top: vv?.offsetTop ?? 0, height: vv?.height ?? window.innerHeight };
  const box = container.getBoundingClientRect();
  const pageDelta = pageScrollDelta(box, visible);
  if (pageDelta !== 0) window.scrollBy({ top: pageDelta });

  const header = container.querySelector("thead")?.getBoundingClientRect().height ?? 0;
  const cell = (el.closest("td") ?? el).getBoundingClientRect();
  const delta = innerScrollDelta(cell, box, header);
  if (Math.abs(delta) > 1) container.scrollTop += delta;
}

/** 창을 보이는 영역 안에 두는 위치와 최대 높이. visualViewport가 없으면 null(CSS 기본값 사용). */
export type VisibleBox = { top: number; height: number };

/** 현재 보이는 영역(키보드가 올라오면 줄어들고 아래로 스크롤되면 offsetTop이 커진다). */
export const readVisibleBox = (): VisibleBox | null => {
  const vv = window.visualViewport;
  return vv ? { top: vv.offsetTop, height: vv.height } : null;
};
