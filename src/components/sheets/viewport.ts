// 아이패드 화상 키보드가 올라오면 보이는 영역(visual viewport)이 줄고 가려진 셀은 보이지 않는다.
// 활성 셀을 그리드의 머리글 바로 아래로, 그리드를 보이는 영역의 위쪽으로 올리는 계산(순수 함수)과 그것을 적용하는 함수.

import { appBarBottom } from "./grid-arrows";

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
  return { top, maxHeight: Math.floor(visible.offsetTop + visible.height - top - 8) }; // 최소 높이를 두지 않는다: 아래 단추가 키보드 뒤로 간다
}

/** client 좌표(getBoundingClientRect)에서 보이는 영역. 윗변은 pageTop − scrollY다: Chromium은 offsetTop과 같고, 키보드가 올라온 iPadOS는 0이다. */
export const clientVisibleBox = (visible: { pageTop: number; height: number }, scrollY: number): VisibleBox => ({ top: visible.pageTop - scrollY, height: visible.height });

/** 키보드가 올라온 동안 그 칸이 키보드 위에 이미 보이는가: 그리드 상자 안이고, 고정 머리글이나 앱의 첫 줄에 덮이지 않았다. */
export function cellShown(el: HTMLElement, container: HTMLElement): boolean {
  const vv = window.visualViewport;
  if (!vv || !keyboardUp(vv, document.documentElement.clientHeight)) return false;
  const visible = clientVisibleBox(vv, window.scrollY);
  const at = (el.closest("td") ?? el).getBoundingClientRect();
  const box = container.getBoundingClientRect();
  const head = container.querySelector("thead th")?.getBoundingClientRect(); // 붙는 것은 thead가 아니라 머리글 칸이다
  const covered = head !== undefined && head.top < at.bottom - 1 && head.bottom > at.top + 1;
  return !covered && at.top >= Math.max(visible.top, appBarBottom(), box.top) && at.bottom <= Math.min(visible.top + visible.height, box.bottom);
}

/**
 * 입력한 셀(el)을 그리드(container) 안에서 머리글 아래로 올리고, 그리드를 보이는 영역 위쪽으로 가져온다.
 * 키보드가 올라와 있고 이미 보이면 움직이지 않는다(Safari가 알맞게 밀어 둔 것을 되돌리지 않는다).
 */
export function placeActiveCell(el: HTMLElement, container: HTMLElement): void {
  if (cellShown(el, container)) return;
  const vv = window.visualViewport;
  const visible = vv ? clientVisibleBox(vv, window.scrollY) : { top: 0, height: window.innerHeight };
  const keyboard = vv !== null && keyboardUp(vv, document.documentElement.clientHeight);
  const top = keyboard ? Math.max(visible.top, appBarBottom()) : visible.top;
  const pageDelta = pageScrollDelta(container.getBoundingClientRect(), { top, height: visible.top + visible.height - top });
  if (pageDelta !== 0) window.scrollBy({ top: pageDelta });

  const header = container.querySelector("thead")?.getBoundingClientRect().height ?? 0;
  const delta = innerScrollDelta((el.closest("td") ?? el).getBoundingClientRect(), container.getBoundingClientRect(), header);
  if (Math.abs(delta) > 1) container.scrollTop += delta;

  // 그리드의 최소 높이가 남은 자리보다 크면 마지막 행이 키보드 뒤에 남는다. 문서가 짧으면 끝에서 막힌다.
  const under = (el.closest("td") ?? el).getBoundingClientRect().bottom - (visible.top + visible.height);
  if (keyboard && under > 0) window.scrollBy({ top: under + 8 });
}

/** 창을 보이는 영역 안에 두는 위치와 최대 높이. visualViewport가 없으면 null(CSS 기본값 사용). */
export type VisibleBox = { top: number; height: number };

/** 현재 보이는 영역(키보드가 올라오면 줄어들고 아래로 스크롤되면 offsetTop이 커진다). */
export const readVisibleBox = (): VisibleBox | null => {
  const vv = window.visualViewport;
  return vv ? { top: vv.offsetTop, height: vv.height } : null;
};
