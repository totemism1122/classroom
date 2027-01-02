"use client";

import { useCallback, useLayoutEffect, useRef, type ChangeEvent } from "react";

/** 늘 같은 onChange 처리기를 돌려주고 부를 때는 마지막에 받은 onChange를 쓴다(memo한 입력란용, 이슈 241). */
export function useTextChange<E extends HTMLInputElement | HTMLTextAreaElement>(onChange: (text: string) => void) {
  const latest = useRef(onChange);
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  return useCallback((event: ChangeEvent<E>) => latest.current(event.target.value), []);
}
