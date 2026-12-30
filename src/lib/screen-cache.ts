// 화면 캐시에 앞사람의 화면이 남는 것을 막는다(이슈 292, 공용 기기). 로그인한 화면(AppShell)을 그린 문서에서 화면 안 이동으로
// 로그인 화면에 오면, 누가 들어가기 전에도 뒤로 가기에 앞사람의 이름·글이 캐시에서 보인다. 문서를 새로 읽으면 캐시가 없어진다.
// router.refresh()는 쓰지 않는다: 요청 중에 다른 곳으로 가면 Next가 로그인 주소로 문서를 다시 옮겨 그 이동을 가로챈다.

import { useSyncExternalStore } from "react";

let shown = false; // 문서마다 새로 시작하므로 새로 읽은 뒤에는 되풀이되지 않는다

export function markSignedInScreen(): void {
  shown = true;
}

/** 로그아웃처럼 router.refresh()로 캐시를 버리는 이동 앞에서 부른다. 로그인 화면을 또 새로 읽으면 그 사이의 이동과 부딪친다. */
export function markScreenCacheDropped(): void {
  shown = false;
}

/** 로그인한 화면이 캐시에 있으면 새로 읽고 true. 부른 쪽은 새로 읽기에 끊길 요청을 보내지 않는다. */
export function reloadIfSignedInScreenCached(): boolean {
  if (shown) window.location.reload();
  return shown;
}

const subscribeNothing = () => () => {};

/** 새로 읽기로 정해진 로그인 화면인가. 화면 안 이동의 첫 렌더부터 true라, 읽히는 동안 입력을 잠글 수 있다(이슈 302). 평소에는 false다. */
export const useReloadPending = () => useSyncExternalStore(subscribeNothing, () => shown, () => false);
