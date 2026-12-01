// 관리자 화면이 함께 쓰는 클래스 묶음. 색·간격은 tailwind.config 토큰만 쓴다(절대 규칙 11).
const BUTTON_BASE = "inline-flex min-h-touch items-center justify-center gap-2 rounded px-4 disabled:cursor-not-allowed";
export const BTN = `${BUTTON_BASE} border border-line-strong bg-bg hover:bg-accent-soft disabled:text-fg-muted`;
export const BTN_PRIMARY = `${BUTTON_BASE} bg-accent font-semibold text-white hover:bg-accent-hover disabled:bg-fg-muted`;
export const BTN_DANGER = `${BUTTON_BASE} bg-danger font-semibold text-white disabled:bg-fg-muted`;
export const INPUT = "min-h-touch rounded border border-line-strong bg-bg px-3 disabled:bg-bg-subtle disabled:text-fg-muted";
// WebKit(macOS·iOS Safari)은 꾸민 <select>의 min-height를 덮어써 29px(iOS)·18px(macOS)로 줄이지만 명시한 height는 지킨다.
export const SELECT = `h-touch ${INPUT}`;
export const LABEL = "text-head font-normal text-fg-muted";
export const CARD = "rounded border border-line bg-bg p-4";
export const TH = "border-b border-line-strong bg-bg-subtle px-3 py-2 text-left text-head";
export const TD = "border-b border-line px-3 py-2 align-middle";
