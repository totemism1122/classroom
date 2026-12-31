import type { DOMAttributes, KeyboardEvent } from "react";

// 학생 표의 방향키 이동(이슈 306). 쓰던 글을 건드리지 않는 것이 먼저다: 한글 조합 중이거나 보조키와 함께 누르면 아무것도 하지 않고,
// 글 칸의 ←·→는 커서가 그쪽 끝에 있을 때만 옮긴다.
// 고르는 칸은 방향키로 지나가다 값이 모르게 바뀌지 않게, 들어온 길을 data-arrow에 둔다.
// nav(방향키로 들어옴): 네 방향 모두 칸 옮기기. open(Space·Alt+↓를 누름): 원래 동작. shown(연 뒤 브라우저가 목록이 열렸다고 함): 원래 동작이고, 닫혔다고 하면 nav다.
// Enter는 닫힌 칸을 열지 않는 브라우저가 있어 nav에서 눌러도 열렸다고 하기 전까지 nav이고, open·shown에서 누른 Enter는 고르기라 그대로 둔다.
// 고르거나 Escape를 눌러도 nav로 돌아간다. 표시가 없으면(Tab·누르기) 원래 동작이다.
// 긴 글은 표 밖의 창에서 쓰므로(표의 칸은 단추다) 그 안의 방향키는 여기에 오지 않는다. 초점이 옮겨 가면 앞 칸의 blur 저장이 그대로 일어난다.

// iPadOS·iOS의 WebKit은 스크립트의 focus()만으로 고르는 창을 연다(이슈 328): 고르는 칸은 목록이 열려 방향키가 막히고, 빈 날짜 칸은 오늘 날짜가 채워져 저장된다.
// 거기서는 고르는 칸·날짜 칸에 들어갈 때 입력기가 아니라 칸(td)에 초점을 둔다: 방향키는 칸 옮기기이고, Space·Enter가 입력기에 초점을 준다.
// 고르는 칸에서 고르거나 입력기가 닫혀 초점이 어디에도 없게 되면 다시 칸으로 온다.

type Arrow = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

/** 칸의 입력기(메모 표시 단추와 삭제 단추는 뺀다). 잠겼거나 조작할 것이 없는 칸은 null이라 건너뛴다. */
const controlIn = (cell: Element) => cell.querySelector<HTMLElement>(":scope > div > div :is(input, select, button):not(:disabled)");

/** 누른 방향에서 가장 가까운, 조작할 수 있는 칸. 첫 칸(번호)은 대상이 아니다. */
function nextControl(cell: HTMLTableCellElement, key: Arrow): HTMLElement | null {
  const row = cell.parentElement as HTMLTableRowElement;
  const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    for (let i = cell.cellIndex + step; i > 0 && i < row.cells.length; i += step) {
      const control = controlIn(row.cells[i]);
      if (control) return control;
    }
    return null;
  }
  const rows = (row.parentElement as HTMLTableSectionElement).rows;
  for (let i = row.sectionRowIndex + step; i >= 0 && i < rows.length; i += step) {
    const control = controlIn(rows[i].cells[cell.cellIndex]);
    if (control) return control;
  }
  return null;
}

/** 앱의 상단 고정 막대(app-shell의 header)의 아래 끝. 없으면 0이다. */
function appBarBottom(): number {
  const bar = Array.from(document.querySelectorAll("header")).find((header) => getComputedStyle(header).position === "sticky");
  return bar ? bar.getBoundingClientRect().bottom : 0;
}

/**
 * 스크립트가 초점을 주면 고르는 창이 열리는 입력기인가(iPadOS·iOS WebKit의 select·date). 이 속성은 그 WebKit만 안다(데스크톱 사파리·크롬북은 모른다).
 */
const opensPicker = (control: EventTarget): control is HTMLSelectElement | HTMLInputElement =>
  (control instanceof HTMLSelectElement || (control instanceof HTMLInputElement && control.type === "date")) && CSS.supports("-webkit-touch-callout", "none");

/** 입력기 대신 그 칸(td)에 초점을 둔다. 머무는 동안만 초점 대상이고, 낭독기가 읽을 이름과 값을 붙인다(떠날 때 onBlur가 뗀다). */
function focusCell(control: HTMLSelectElement | HTMLInputElement) {
  const cell = control.closest("td")!;
  const value = control instanceof HTMLSelectElement ? (control.selectedOptions[0]?.text ?? "") : control.value || "비어 있음";
  cell.tabIndex = -1;
  cell.setAttribute("aria-label", `${control.getAttribute("aria-label")}, ${value}`);
  cell.focus({ preventScroll: true });
}

/** 초점을 돌려줄 때(창을 닫은 뒤 등): 고르는 창이 열릴 입력기면 그 칸에 둔다. */
export function returnFocus(element: HTMLElement) {
  if (opensPicker(element) && element.closest("td")) focusCell(element);
  else element.focus();
}

/** 초점을 옮기고, 고정 머리글·번호 칸·앱 상단 막대 밑에 들어가면 그만큼 더 민다(브라우저의 초점 스크롤은 고정 영역을 모른다). */
function reveal(control: HTMLElement) {
  if (opensPicker(control)) focusCell(control);
  else {
    control.focus({ preventScroll: true });
    if (control instanceof HTMLSelectElement) control.dataset.arrow = "nav";
  }
  const cell = control.closest("td")!;
  cell.scrollIntoView({ block: "nearest", inline: "nearest" });
  const table = cell.closest("table")!;
  const scroller = table.parentElement!;
  const above = table.tHead!.rows[0].cells[0].getBoundingClientRect().bottom - cell.getBoundingClientRect().top;
  if (above > 0) scroller.scrollTop -= above;
  const under = (cell.parentElement as HTMLTableRowElement).cells[0].getBoundingClientRect().right - cell.getBoundingClientRect().left;
  if (under > 0) scroller.scrollLeft -= under;
  const behind = appBarBottom() - cell.getBoundingClientRect().top; // 표를 민 뒤에도 페이지가 내려가 있으면 막대 뒤다
  if (behind > 0) window.scrollBy(0, -behind);
}

/** 방향키로 들어온 고르는 칸(data-arrow가 있는 select). 아니면 null. */
const arrowSelect = (target: EventTarget) => (target instanceof HTMLSelectElement && target.dataset.arrow ? target : null);

/** 브라우저가 이 칸의 목록이 열려 있다고 하는가. :open을 모르는 브라우저는 아니라고 본다. */
function listOpen(select: HTMLSelectElement): boolean {
  try {
    return select.matches(":open");
  } catch {
    return false;
  }
}

/**
 * 여는 키를 눌렀다. 다음 프레임에도 상태가 그대로(until)이고 목록이 열려 있으면 shown이며, 그때만 나중의 "닫힘"을 믿는다(:open이 늘 거짓인 브라우저에서도 Space로 고를 수 있게).
 * 그전까지 Space·Alt+↓는 원래 동작(open)이고, Enter는 값이 바뀌지 않는 nav다.
 */
function opening(select: HTMLSelectElement, until: "open" | "nav") {
  select.dataset.arrow = until;
  requestAnimationFrame(() => {
    if (select.dataset.arrow === until && listOpen(select)) select.dataset.arrow = "shown";
  });
}

/** 연 목록에서 고르거나 닫았으면 다시 칸 옮기기다. */
function backToNav(target: EventTarget) {
  const select = arrowSelect(target);
  if (select) select.dataset.arrow = "nav";
}

/** 누르거나 떠난 칸은 원래 동작이다. */
const release = (target: EventTarget) => delete arrowSelect(target)?.dataset.arrow;

function onKeyDown(event: KeyboardEvent<HTMLElement>) {
  const { key, target, nativeEvent } = event;
  const select = arrowSelect(target);
  const onCell = target instanceof HTMLTableCellElement ? target : null; // focusCell로 들어온 칸
  if (onCell && (key === " " || key === "Enter")) {
    event.preventDefault();
    const inner = controlIn(onCell);
    if (inner instanceof HTMLSelectElement) inner.dataset.arrow = "nav"; // 초점이 select에 남아도 방향키는 칸 옮기기다
    inner?.focus({ preventScroll: true });
    return;
  }
  if (select?.dataset.arrow === "shown" && !listOpen(select)) select.dataset.arrow = "nav";
  if (select && key === "Enter") {
    if (select.dataset.arrow === "nav") opening(select, "nav");
    return;
  }
  if (select && (key === " " || (event.altKey && key === "ArrowDown"))) {
    opening(select, "open");
    return;
  }
  if (onCell && key === "Tab" && !event.shiftKey) {
    // 칸에서 Tab을 누르면 제 입력기로 들어가 창이 열린다: 건너뛰고 다음 것으로 간다(입력기에서 Tab을 누른 것과 같다)
    const inner = controlIn(onCell);
    if (inner) {
      inner.tabIndex = -1;
      setTimeout(() => inner.removeAttribute("tabindex")); // Tab의 기본 동작은 이 처리 직후에 끝난다
    }
    return;
  }
  if (key === "Escape") return backToNav(target);
  if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "ArrowLeft" && key !== "ArrowRight") return;
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  if (nativeEvent.isComposing || event.keyCode === 229) return; // 사파리는 조합을 확정하는 키를 keyCode 229로 보낸다
  if (!(target instanceof HTMLElement)) return;
  if (target instanceof HTMLSelectElement) {
    if (target.dataset.arrow !== "nav") return;
    event.preventDefault(); // 갈 칸이 없어도, Shift와 함께여도 값이 바뀌지 않게
  }
  if (onCell) event.preventDefault(); // 갈 칸이 없어도 표가 밀리지 않게
  const cell = target.closest("td");
  if (!cell || cell.cellIndex === 0) return;

  const vertical = key === "ArrowUp" || key === "ArrowDown";
  const date = target instanceof HTMLInputElement && target.type === "date";
  if (date) {
    if (!vertical) return; // 연·월·일 사이의 이동. 지금 어느 부분인지 알 수 없어 옆 칸으로 가지 않는다(Tab으로 간다)
    event.preventDefault(); // ↑·↓가 날짜를 바꾸지 않게: 갈 칸이 없어도, Shift와 함께여도
  }
  if (event.shiftKey) return;
  if (!vertical && target instanceof HTMLInputElement && target.type === "text") {
    const edge = key === "ArrowLeft" ? 0 : target.value.length;
    if (target.selectionStart !== edge || target.selectionEnd !== edge) return;
  }
  const next = nextControl(cell, key);
  if (!next) return;
  event.preventDefault(); // 옮겨 간 칸에 이 키의 기본 동작이 이어지지 않게
  reveal(next);
  if (next instanceof HTMLInputElement && next.type === "text") {
    const at = key === "ArrowRight" ? 0 : next.value.length; // 들어간 쪽 끝. 위·아래에서는 이어 쓰게 글 끝
    next.setSelectionRange(at, at);
  }
}

/** 표 본문(tbody)에 거는 처리기. */
export const arrowKeyHandlers: DOMAttributes<HTMLElement> = {
  onKeyDown,
  // 목록이 키를 가져간 뒤 닫히면 keyup만 올 수 있다
  onKeyUp: (event) => {
    if (event.key === "Escape") backToNav(event.target);
  },
  onChange: ({ target }) => {
    backToNav(target);
    // 날짜는 창 안에서 달·해를 넘길 때도 change가 올 수 있어, 닫힌 뒤(onBlur)에 돌아온다
    if (target instanceof HTMLSelectElement && opensPicker(target)) focusCell(target);
  },
  onPointerDown: (event) => release(event.target),
  onBlur: ({ target, relatedTarget }) => {
    if (document.activeElement === target) return; // 창을 벗어난 것(초점 요소는 그대로)은 떠난 것이 아니다
    release(target);
    if (target instanceof HTMLTableCellElement) {
      target.removeAttribute("tabindex");
      target.removeAttribute("aria-label");
    } else if (!relatedTarget && opensPicker(target)) {
      // 고르는 창이 닫히며 초점이 어디에도 없게 되면 방향키가 듣지 않는다
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && target.isConnected && !target.disabled) focusCell(target);
      });
    }
  },
};
