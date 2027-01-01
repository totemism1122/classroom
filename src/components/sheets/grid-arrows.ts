import { useSyncExternalStore, type DOMAttributes, type KeyboardEvent } from "react";

// 학생 표의 방향키 이동(이슈 306). 쓰던 글을 건드리지 않는 것이 먼저다: 한글 조합 중이거나 보조키와 함께 누르면 아무것도 하지 않고,
// 글 칸의 ←·→는 커서가 그쪽 끝에 있을 때만 옮긴다.
// 고르는 칸은 방향키로 지나가다 값이 모르게 바뀌지 않게, 들어온 길을 data-arrow에 둔다.
// nav(방향키로 들어옴): 네 방향 모두 칸 옮기기. open(Space·Alt+↓를 누름): 원래 동작. shown(연 뒤 브라우저가 목록이 열렸다고 함): 원래 동작이고, 닫혔다고 하면 nav다.
// Enter는 닫힌 칸을 열지 않는 브라우저가 있어 nav에서 눌러도 열렸다고 하기 전까지 nav이고, open·shown에서 누른 Enter는 고르기라 그대로 둔다.
// 고르거나 Escape를 눌러도 nav로 돌아간다. 표시가 없으면(Tab·누르기) 원래 동작이다.
// 긴 글은 표 밖의 창에서 쓰므로(표의 칸은 단추다) 그 안의 방향키는 여기에 오지 않는다. 초점이 옮겨 가면 앞 칸의 blur 저장이 그대로 일어난다.

// iPadOS·iOS의 WebKit은 스크립트의 focus(), Tab, 화면 키보드 위의 이전·다음 단추로 초점이 오면 고르는 창을 연다(이슈 328):
// 고르는 칸은 목록이 열려 방향키가 막히고, 빈 날짜 칸은 오늘 날짜가 채워져 저장된다. 거기서는 고르는 칸·날짜 칸의 입력기를 순서에서 빼고(tabindex=-1)
// 그 칸(td, tabindex=0)을 넣는다. 방향키·Tab은 칸에 멈추고 Space·Enter가 입력기에 초점을 준다. 누르기와 낭독기로는 입력기에 그대로 닿는다.
// 고르는 칸에서 고르거나 입력기가 닫혀 초점이 어디에도 없게 되면 다시 칸으로 온다.

type Arrow = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

/** 입력기 대신 초점을 받는 칸: 표의 td와 쓰기 칸의 감싼 칸(data-cell, ADR 0040 7절). */
const CELL = "td, [data-cell]";
const isCell = (target: EventTarget): target is HTMLTableCellElement | HTMLDivElement => target instanceof HTMLElement && target.matches(CELL);

/** 칸의 입력기(메모 표시 단추와 삭제 단추는 뺀다). 잠겼거나 조작할 것이 없는 칸은 null이라 건너뛴다. */
const controlIn = (cell: Element) => cell.querySelector<HTMLElement>(cell.matches("td") ? ":scope > div > div :is(input, select, button):not(:disabled)" : ":is(input, select):not(:disabled)");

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

/** 앱의 상단 고정 막대(app-shell의 header) */
const appBar = () => Array.from(document.querySelectorAll("header")).find((header) => getComputedStyle(header).position === "sticky");
/** 막대의 아래 끝(client 좌표)과 높이. 없으면 0이다. */
export const appBarBottom = (): number => appBar()?.getBoundingClientRect().bottom ?? 0;
export const appBarHeight = (): number => appBar()?.offsetHeight ?? 0;

/** 키 입력이나 이전·다음 단추로 초점이 오면 고르는 창을 여는 WebKit(iPadOS·iOS)인가. 이 속성은 그 WebKit만 안다(데스크톱 사파리·크롬북은 모른다). */
const touchWebKit = () => CSS.supports("-webkit-touch-callout", "none");
const never = () => () => {};
/** 서버에서 그릴 때는 아니라고 하고 브라우저에서 다시 그린다(하이드레이션이 어긋나지 않게). */
export const useTouchWebKit = () => useSyncExternalStore(never, touchWebKit, () => false);

const opensPicker = (control: EventTarget): control is HTMLSelectElement | HTMLInputElement =>
  (control instanceof HTMLSelectElement || (control instanceof HTMLInputElement && control.type === "date")) && touchWebKit();

/** 입력기 대신 초점을 둘 그 칸. */
const cellOf = (control: Element) => control.closest<HTMLElement>(CELL)!;

let restoring = false;
/** 있던 곳으로 초점을 돌려놓는 중인가: 그때는 화면을 밀지 않는다(student-sheet의 onFocusCapture). */
export const isRestoringFocus = () => restoring;
function restore(cell: HTMLElement) {
  restoring = true;
  cell.focus({ preventScroll: true });
  restoring = false;
}

let returning = false;
/** 창을 닫은 뒤의 복귀인가: 학생이 옮긴 것이 아니라 쓰기 칸의 행은 그대로다(sheet-grid). */
export const isReturningFocus = () => returning;

/** 창을 닫은 뒤의 초점 복귀. 고르는 창이 열릴 입력기면 그 칸에 둔다. */
export function returnFocus(element: HTMLElement) {
  returning = true;
  if (isCell(element)) restore(element);
  else if (opensPicker(element) && element.closest(CELL)) restore(cellOf(element));
  else element.focus();
  returning = false;
}

/** 초점을 옮기고, 고정 머리글·번호 칸·앱 상단 막대 밑에 들어가면 그만큼 더 민다(브라우저의 초점 스크롤은 고정 영역을 모른다). */
function reveal(control: HTMLElement) {
  if (opensPicker(control)) cellOf(control).focus({ preventScroll: true });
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
  const onCell = isCell(target) ? target : null; // 입력기 대신 초점을 받은 칸
  if (onCell && (key === " " || key === "Enter") && !event.ctrlKey && !event.metaKey) {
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
  if (onCell && key === "Backspace") event.preventDefault(); // 쓰는 곳이 아니라 뒤로 가기가 될 수 있다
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

/** 표 본문(tbody)과 쓰기 칸의 감싼 칸에 거는 처리기. */
export const arrowKeyHandlers: DOMAttributes<HTMLElement> = {
  onKeyDown,
  // 목록이 키를 가져간 뒤 닫히면 keyup만 올 수 있다
  onKeyUp: (event) => {
    if (event.key === "Escape") backToNav(event.target);
  },
  // 칸에 초점이 있는 동안 낭독기가 읽을 이름과 값(늘 두면 표를 읽을 때 칸 내용을 가린다)
  onFocus: ({ target }) => {
    if (!isCell(target)) return;
    const control = controlIn(target);
    if (!(control instanceof HTMLSelectElement || control instanceof HTMLInputElement)) return;
    const value = control instanceof HTMLSelectElement ? (control.selectedOptions[0]?.text ?? "") : control.value || "비어 있음";
    target.setAttribute("aria-label", `${control.getAttribute("aria-label")}, ${value}`);
  },
  onChange: ({ target }) => {
    backToNav(target);
    // 날짜는 창 안에서 달·해를 넘길 때도 change가 올 수 있어, 닫힌 뒤(onBlur)에 돌아온다
    if (target instanceof HTMLSelectElement && opensPicker(target)) restore(cellOf(target));
  },
  onPointerDown: (event) => release(event.target),
  onBlur: ({ target, relatedTarget }) => {
    if (document.activeElement === target) return; // 창을 벗어난 것(초점 요소는 그대로)은 떠난 것이 아니다
    release(target);
    if (isCell(target)) target.removeAttribute("aria-label");
    else if (!relatedTarget && opensPicker(target)) {
      // 고르는 창이 닫히며 초점이 어디에도 없게 되면 방향키가 듣지 않는다
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && target.isConnected && !target.disabled) restore(cellOf(target));
      });
    }
  },
};
