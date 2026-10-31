import { useSyncExternalStore } from "react";

const subscribeNothing = () => () => {};

/**
 * 서버 렌더와 하이드레이션 직전에는 false, 하이드레이션이 끝난 뒤에는 true.
 * 하이드레이션 전에는 React 이벤트 처리기가 아직 없어서, 그때 한 입력은 state에 반영되지 않고 폼 제출은 브라우저의 기본 동작(GET 이동)이 된다(이슈 #24).
 * 입력과 제출 버튼을 이 값으로 잠가 그 구간의 상호작용을 막는다.
 */
export const useHydrated = () => useSyncExternalStore(subscribeNothing, () => true, () => false);
