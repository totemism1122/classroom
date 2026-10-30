// 화면을 떠나면 사라지는 값(인쇄용 코드 쪽지, 임시 비밀번호)이 메모리에 있을 때의 이탈 경고.
// 브라우저 새로고침·탭 닫기·주소 이동은 beforeunload로 막고(use-leave-guard.ts), 앱 안의 메뉴·로그아웃 클릭은
// 셸이 confirmLeave()로 먼저 확인한다. 값은 어디에도 저장하지 않는다(절대 규칙 5): 여기에는 경고 문구만 있다.

let message: string | null = null;

export function setLeaveGuard(next: string | null): void {
  message = next;
}

/** 경고할 것이 없으면 true. 있으면 사용자에게 물어 떠나도 되는지 돌려준다. */
export function confirmLeave(): boolean {
  return message === null || window.confirm(message);
}
