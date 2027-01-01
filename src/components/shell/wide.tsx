"use client";

import { useSyncExternalStore } from "react";

// 두 칸이 되는 너비(tailwind의 lg, 1024px)인지를 브라우저에서 안다. 서버와 하이드레이션 때는 false라 첫 화면이 같다.
// 모양은 CSS가 나눈다. 이 값은 보이지 않는 칸에서 요청이 나가면 안 되는 것(첨부)처럼 CSS로 못 하는 일에만 쓴다.

const query = () => window.matchMedia("(min-width: 1024px)");

function subscribe(onChange: () => void) {
  const media = query();
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

// 인쇄할 때는 용지 너비로 바뀌므로 화면에서 마지막으로 본 값을 쓴다(첨부를 떼었다 붙이면 영상 iframe이 새로 생긴다).
let onScreen = false;
const read = () => (window.matchMedia("print").matches ? onScreen : (onScreen = query().matches));

export const useWide = () => useSyncExternalStore(subscribe, read, () => false);

/** 두 칸일 때만 자식을 붙인다. */
export function WideOnly({ children }: { children: React.ReactNode }) {
  return useWide() ? children : null;
}
