// 화면을 떠나면 사라지는 값(인쇄용 코드 쪽지, 임시 비밀번호)이 메모리에 있을 때의 이탈 경고.
// 브라우저 새로고침·탭 닫기·주소 이동은 beforeunload로 막고(use-leave-guard.ts), 앱 안의 메뉴·로그아웃 클릭은
// 셸이 confirmLeave()로 먼저 확인한다. 값은 어디에도 저장하지 않는다(절대 규칙 5): 여기에는 경고 문구만 있다.

let message: string | null = null;
let leaves = 0;

export function setLeaveGuard(next: string | null): void {
  message = next;
}

/** 경고할 것이 없으면 true. 있으면 사용자에게 물어 떠나도 되는지 돌려준다. */
export function confirmLeave(): boolean {
  const leave = message === null || window.confirm(message);
  if (leave) leaves += 1;
  return leave;
}

type Held = { state: unknown; href: string; pathname: string };
/** 마지막으로 본, Next의 상태(__NA)가 있는 history 항목. 건너뛰기 링크가 만든 항목은 state가 없어 그대로 다시 쌓으면 Next가 다른 화면을 그린다. */
let lastNext: Held | null = null;
/** 붙드는 항목(없으면 뒤로·앞으로 가기를 그대로 둔다) */
let held: Held | null = null;
/** 붙드는 동안 이 화면에서 마지막으로 본 스크롤 자리 */
let at: [number, number] = [0, 0];

/** on이 false여도 불러 지금 항목을 기억해 둔다(고치기 전에 건너뛰기 링크를 누를 수 있다). */
export function holdHistory(on: boolean): void {
  const { href, pathname, hash } = window.location;
  const state = window.history.state as { __NA?: boolean } | null;
  if (state?.__NA) lastNext = { state, pathname, href: href.replace(hash, "") };
  held = on && lastNext?.pathname === pathname ? lastNext : null;
  at = [window.scrollX, window.scrollY];
}

/**
 * 앱 안의 뒤로·앞으로 가기도 묻는다. 거절하면 지금 화면의 항목과 스크롤 자리를 되돌리고 Next에는 알리지 않는다(여러 칸을 건너뛰어도 남는다).
 * Chromium은 window의 popstate를 등록한 순서로 부르므로 Next의 처리기보다 먼저 등록해야 한다: src/instrumentation-client.ts가 한 번 부른다.
 */
export function watchHistory(): void {
  window.addEventListener("scroll", () => {
    if (held && window.location.pathname === held.pathname) at = [window.scrollX, window.scrollY]; // 옮겨 간 항목의 자리는 적지 않는다
  }, { passive: true });
  window.addEventListener("popstate", (event) => {
    if (!held || window.location.pathname === held.pathname) return; // 같은 화면 안의 이동(본문으로 건너뛰기)
    const [x, y] = at;
    if (confirmLeave()) return;
    event.stopImmediatePropagation();
    window.history.pushState(held.state, "", held.href);
    // 브라우저가 옮겨 간 항목의 스크롤 자리를 되살린 뒤에도 다시 맞춘다
    window.scrollTo(x, y);
    requestAnimationFrame(() => window.scrollTo(x, y));
  });
}

/** 지금까지 떠나기로 한 횟수. 요청을 기다린 뒤 스스로 화면을 옮기기 전에, 그사이 사용자가 다른 곳으로 가기로 했는지 본다. */
export const leaveCount = () => leaves;
