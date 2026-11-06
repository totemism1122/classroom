// 문항을 흐려야 하는지의 판정(ADR 0018 6절·이슈 #85). 브라우저 없이 시험할 수 있게 순수 함수로 둔다.
// 숨김(hidden)이나 창 비활성(blurred)이면 흐리고, 둘 다 풀려 돌아온 뒤에도 HOLD_AFTER_RETURN_MS 동안은 흐림을 유지한다(holding).
// 돌아온 순간 곧바로 풀면 사용자가 흐림을 볼 수 있는 시점에는 이미 풀려 있다.

/** 돌아온 뒤 흐림을 유지하는 시간(밀리초) */
export const HOLD_AFTER_RETURN_MS = 1000;

export type ObscureState = { hidden: boolean; blurred: boolean; holding: boolean };
export type ObscureEvent = "hide" | "show" | "blur" | "focus" | "holdEnd";

export const INITIAL_OBSCURE_STATE: ObscureState = { hidden: false, blurred: false, holding: false };

/**
 * 문서 가시성이 바뀌었을 때 보낼 이벤트. 보이게 돌아왔는데 문서에 초점이 있으면 focus도 함께 보낸다:
 * 주소창 blur 뒤 bfcache 복원이나 iOS가 복귀 때 focus를 생략하는 경우에 blurred가 남아 흐림이 영영 안 풀리는 것을 막는다.
 */
export function visibilityEvents(visible: boolean, hasFocus: boolean): ObscureEvent[] {
  if (!visible) return ["hide"];
  return hasFocus ? ["show", "focus"] : ["show"];
}

export function isObscured(state: ObscureState): boolean {
  return state.hidden || state.blurred || state.holding;
}

export function obscureReducer(state: ObscureState, event: ObscureEvent): ObscureState {
  if (event === "holdEnd") return state.holding ? { ...state, holding: false } : state;
  const hidden = event === "hide" ? true : event === "show" ? false : state.hidden;
  const blurred = event === "blur" ? true : event === "focus" ? false : state.blurred;
  if (hidden === state.hidden && blurred === state.blurred) return state;
  const away = hidden || blurred;
  const wasAway = state.hidden || state.blurred;
  // 가려지면 유지를 취소하고, 가려진 상태에서 모두 풀리는 순간 유지를 시작한다. 그 밖에는 유지를 그대로 둔다.
  const holding = away ? false : wasAway ? true : state.holding;
  return { hidden, blurred, holding };
}
