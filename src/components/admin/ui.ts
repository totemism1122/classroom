// 관리자 화면이 함께 쓰는 클래스 묶음. 색·간격은 tailwind.config 토큰만 쓴다(절대 규칙 11).
export const BTN = "inline-flex min-h-touch items-center justify-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
export const BTN_PRIMARY =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";
export const BTN_DANGER =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-danger px-4 font-semibold text-white disabled:cursor-not-allowed disabled:bg-fg-muted";
export const INPUT = "min-h-touch rounded border border-line-strong bg-bg px-3 disabled:bg-bg-subtle disabled:text-fg-muted";
export const LABEL = "text-head font-normal text-fg-muted";
export const CARD = "rounded border border-line bg-bg p-4";
export const TH = "border-b border-line-strong bg-bg-subtle px-3 py-2 text-left text-head";
export const TD = "border-b border-line px-3 py-2 align-middle";
