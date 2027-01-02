"use client";

import { useEffect, useRef } from "react";
import { returnFocus } from "./grid-arrows";

// 표 화면의 창(사진 창·문항 창·메모 창·긴 글 창)이 쓰는 초점 관리: 열릴 때 창으로 초점을 옮기고 닫히면 연 버튼으로 돌려주며, Tab은 창 안에서만 돈다. Esc는 닫는다.

const FOCUSABLE = 'button:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export function useDialogFocus(onClose: () => void, initialFocus?: React.RefObject<HTMLElement | null>) {
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    (initialFocus?.current ?? sectionRef.current)?.focus(); // 창 안에 바로 쓸 곳이 있으면(긴 글 창) 거기로, 아니면 창 자체로
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) returnFocus(opener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열릴 때 한 번만
  }, []);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") return onClose();
    if (event.key !== "Tab" || !sectionRef.current) return;
    const items = Array.from(sectionRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return event.preventDefault(); // 모두 꺼진 동안 Tab이 뒤 화면으로 가지 않게
    const [first, last] = [items[0], items[items.length - 1]];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === sectionRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  return { sectionRef, onKeyDown };
}
