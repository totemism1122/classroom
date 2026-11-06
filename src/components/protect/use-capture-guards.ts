"use client";

import { useEffect, useReducer } from "react";
import { flushSync } from "react-dom";
import { HOLD_AFTER_RETURN_MS, INITIAL_OBSCURE_STATE, isObscured, obscureReducer, visibilityEvents, type ObscureEvent } from "./obscure-state";

// 복사·저장·인쇄를 번거롭게 하고(ADR 0018 6절·이력 #54), 탭을 떠나거나 창이 비활성이면 내용을 가린다.
// 문항 화면이 떠 있는 동안만 document에 건다. 선택이 없으면 복사 이벤트는 문항 요소가 아니라 초점 요소·body에서 일어나므로 문항 영역이 아니라 document에 거는 것이다.
// 한계: 개발자 도구로 해제할 수 있고, 스크린샷·촬영은 못 막는다.

const CANCELED_EVENTS = ["copy", "cut", "contextmenu", "dragstart", "selectstart"] as const;
/** Ctrl/⌘와 함께 눌렀을 때 막는 글쇠: 복사·인쇄·저장 */
const BLOCKED_KEYS = new Set(["c", "p", "s"]);

/** 학생이 글을 쓰는 칸(input·textarea·select·contenteditable): 자기 글의 복사·선택은 막지 않는다(3단계 AI 질답 입력칸 대비). */
export function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  if (!element || typeof element.tagName !== "string") return false;
  return element.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName.toUpperCase());
}

const cancel = (event: Event) => {
  if (!isEditableTarget(event.target)) event.preventDefault();
};

function blockShortcut(event: KeyboardEvent) {
  if (isEditableTarget(event.target)) return;
  if ((event.ctrlKey || event.metaKey) && BLOCKED_KEYS.has(event.key.toLowerCase())) event.preventDefault();
}

/**
 * 막기 이벤트를 걸고, 문서가 숨겨졌거나 창이 비활성인지(= 흐려야 하는지)를 돌려준다.
 * 숨겨지는 순간(visibilitychange·pagehide)은 flushSync로 DOM에 바로 반영해, 백그라운드로 가며 스크립트가 멈추기 전에 흐림이 들어가게 한다.
 * 돌아와도(보임·pageshow·focus) HOLD_AFTER_RETURN_MS 동안은 흐림을 유지한 뒤 푼다(obscure-state.ts). 처음 열 때는 흐리지 않는다(이미 숨겨진 채 열린 경우 제외).
 */
export function useCaptureGuards(): { obscured: boolean } {
  const [state, dispatch] = useReducer(obscureReducer, INITIAL_OBSCURE_STATE);

  useEffect(() => {
    for (const name of CANCELED_EVENTS) document.addEventListener(name, cancel);
    document.addEventListener("keydown", blockShortcut);
    const visibilityNow = (): ObscureEvent[] => visibilityEvents(document.visibilityState !== "hidden", document.hasFocus());
    // 이벤트 처리기에서는 동기로 반영한다. 첫 확인(이미 숨겨진 채 열린 경우)은 effect 안이라 flushSync 없이 보낸다.
    const now = (...events: ObscureEvent[]) =>
      flushSync(() => {
        for (const event of events) dispatch(event);
      });
    const onVisibility = () => now(...visibilityNow());
    const onPageHide = () => now("hide");
    const onPageShow = () => now(...visibilityNow());
    const onBlur = () => now("blur");
    const onFocus = () => now("focus");
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    for (const event of visibilityNow()) dispatch(event);
    return () => {
      for (const name of CANCELED_EVENTS) document.removeEventListener(name, cancel);
      document.removeEventListener("keydown", blockShortcut);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // 유지 중에만 타이머를 둔다. 다시 가려지거나 언마운트되면 cleanup이 취소한다.
  const holding = state.holding;
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => dispatch("holdEnd"), HOLD_AFTER_RETURN_MS);
    return () => clearTimeout(timer);
  }, [holding]);

  return { obscured: isObscured(state) };
}
