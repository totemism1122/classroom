import { useEffect, useRef, useState, type KeyboardEvent } from "react";

/**
 * 단추로 여는 목록(과목 바꾸기, 강좌 고르기, 「관리」)의 공통 동작. rootRef는 단추와 목록을 감싼 칸, listRef는 role="menuitem"을 담은 칸이다.
 * 열리면 지금 것(aria-current)이 아닌 첫 항목에 초점을 두고, 바깥을 누르거나 Tab·Escape로 닫는다. 화살표·Home·End로 옮긴다.
 */
export function useMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const items = () => [...(listRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

  useEffect(() => {
    if (!open) return;
    items().find((item) => !item.hasAttribute("aria-current"))?.focus();
    const onPointerDown = (event: PointerEvent) => !rootRef.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      return setOpen(true);
    }
    if (event.key === "Tab") return setOpen(false);
    if (event.key === "Escape") {
      event.stopPropagation();
      return close();
    }
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === " " && list[at] instanceof HTMLAnchorElement) {
      event.preventDefault(); // 링크는 Space로 눌리지 않고 페이지가 밀린다
      return list[at].click();
    }
    const to = { ArrowDown: at + 1, ArrowUp: at - 1 + list.length, Home: 0, End: list.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    list[to % list.length]?.focus();
  };

  return { open, setOpen, close, onKeyDown, rootRef, buttonRef, listRef };
}
