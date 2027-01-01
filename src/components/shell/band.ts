// 위쪽 띠(바탕 accent, ADR 0040) 위에 놓는 단추·링크의 모양. 초점 테두리는 기본이 accent라 띠에서는 흰색으로 바꾼다.
// 펼친 목록은 흰 바탕이라 여기의 모양을 쓰지 않고, 띠의 흰 글자를 물려받지 않게 text-fg를 준다.
export const BAND_BUTTON =
  "inline-flex min-h-touch min-w-touch items-center justify-center gap-1 whitespace-nowrap rounded px-2 hover:bg-accent-hover focus-visible:outline-white disabled:opacity-60";
