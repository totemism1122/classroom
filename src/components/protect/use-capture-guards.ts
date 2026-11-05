"use client";

import { useEffect, useState } from "react";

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
 * 보이게 돌아오고 창이 다시 활성이 되면 풀린다.
 */
export function useCaptureGuards(): { obscured: boolean } {
  const [hidden, setHidden] = useState(false);
  const [blurred, setBlurred] = useState(false);

  useEffect(() => {
    for (const name of CANCELED_EVENTS) document.addEventListener(name, cancel);
    document.addEventListener("keydown", blockShortcut);
    const onVisibility = () => setHidden(document.visibilityState === "hidden");
    const onBlur = () => setBlurred(true);
    const onFocus = () => setBlurred(false);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    onVisibility(); // 이미 숨겨진 채로 열린 경우
    return () => {
      for (const name of CANCELED_EVENTS) document.removeEventListener(name, cancel);
      document.removeEventListener("keydown", blockShortcut);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  return { obscured: hidden || blurred };
}
