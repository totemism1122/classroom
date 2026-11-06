import { describe, expect, it } from "vitest";
import { HOLD_AFTER_RETURN_MS, INITIAL_OBSCURE_STATE, isObscured, obscureReducer, visibilityEvents, type ObscureEvent, type ObscureState } from "@/components/protect/obscure-state";

// 흐림 판정(이슈 #85): 숨김·비활성이면 흐리고, 돌아와도 잠시 유지한 뒤 푼다. 브라우저 없이 순수 함수로 확인한다.
const run = (events: ObscureEvent[], from: ObscureState = INITIAL_OBSCURE_STATE) => events.reduce(obscureReducer, from);

describe("obscureReducer", () => {
  it("유지 시간은 약 1초다", () => {
    expect(HOLD_AFTER_RETURN_MS).toBe(1000);
  });

  it("처음에는 흐리지 않고, 보이는 채 열려도 유지하지 않는다", () => {
    expect(isObscured(INITIAL_OBSCURE_STATE)).toBe(false);
    expect(isObscured(run(["show"]))).toBe(false);
    expect(isObscured(run(["focus"]))).toBe(false);
  });

  it("이미 숨겨진 채 열리면 흐리다", () => {
    expect(isObscured(run(["hide"]))).toBe(true);
  });

  it("숨김 → 보임: 돌아온 직후에도 흐리고, 유지가 끝나야 풀린다", () => {
    expect(isObscured(run(["hide", "show"]))).toBe(true);
    expect(isObscured(run(["hide", "show", "holdEnd"]))).toBe(false);
  });

  it("blur → focus도 같다", () => {
    expect(isObscured(run(["blur", "focus"]))).toBe(true);
    expect(isObscured(run(["blur", "focus", "holdEnd"]))).toBe(false);
  });

  it("숨김과 blur가 함께면 둘 다 풀려야 유지가 시작된다", () => {
    const onlyShown = run(["blur", "hide", "show"]);
    expect(onlyShown.holding).toBe(false); // 아직 blur 중이다
    expect(isObscured(onlyShown)).toBe(true);
    const bothBack = obscureReducer(onlyShown, "focus");
    expect(bothBack.holding).toBe(true);
    expect(isObscured(obscureReducer(bothBack, "holdEnd"))).toBe(false);
  });

  it("유지 중 다시 숨겨지거나 비활성이 되면 유지를 취소하고, 돌아오면 처음부터 다시 유지한다", () => {
    for (const [away, back] of [["hide", "show"], ["blur", "focus"]] as const) {
      const again = obscureReducer(run(["hide", "show"]), away);
      expect(again.holding).toBe(false);
      expect(isObscured(again)).toBe(true);
      expect(obscureReducer(again, back).holding).toBe(true);
    }
  });

  it("보이게 돌아왔을 때 문서에 초점이 있으면 focus도 보내, focus가 오지 않아도 blur가 남지 않는다", () => {
    expect(visibilityEvents(false, true)).toEqual(["hide"]);
    expect(visibilityEvents(true, false)).toEqual(["show"]);
    expect(visibilityEvents(true, true)).toEqual(["show", "focus"]);
    const afterReturn = run(["blur", "hide", ...visibilityEvents(true, true)]);
    expect(afterReturn.blurred).toBe(false);
    expect(isObscured(obscureReducer(afterReturn, "holdEnd"))).toBe(false);
    // 초점이 없으면(진짜 비활성) 계속 흐리다
    expect(isObscured(obscureReducer(run(["blur", "hide", ...visibilityEvents(true, false)]), "holdEnd"))).toBe(true);
  });

  it("유지 중 오는 그 밖의 이벤트(이미 보임 등)는 유지를 풀지 않고, 늦게 온 holdEnd는 아무것도 바꾸지 않는다", () => {
    const holding = run(["hide", "show"]);
    expect(obscureReducer(holding, "show")).toEqual(holding);
    expect(obscureReducer(holding, "focus")).toEqual(holding);
    expect(obscureReducer(INITIAL_OBSCURE_STATE, "holdEnd")).toEqual(INITIAL_OBSCURE_STATE);
  });
});
