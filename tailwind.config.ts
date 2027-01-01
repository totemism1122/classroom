import type { Config } from "tailwindcss";

/**
 * 디자인 토큰 (ARCHITECTURE.md 6절). hex는 이 파일에만 존재한다(절대 규칙 11).
 * theme.colors는 extend가 아니라 교체이므로 토큰 외 색은 쓸 수 없다.
 */
const config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    colors: {
      transparent: "transparent",
      current: "currentColor",
      white: "#FFFFFF",
      bg: { DEFAULT: "#FFFFFF", subtle: "#F5F7FB" },
      line: { DEFAULT: "#D5DBEA", strong: "#B9C3DB" },
      fg: { DEFAULT: "#1F2328", muted: "#5B6168" },
      accent: { DEFAULT: "#115E59", hover: "#0F766E", soft: "#E6F4F1" },
      success: "#15803D",
      warning: "#B45309",
      danger: "#B91C1C",
    },
    screens: {
      md: "768px",
      lg: "1024px",
    },
    fontFamily: {
      sans: [
        "Pretendard",
        "Pretendard Variable",
        "-apple-system",
        "BlinkMacSystemFont",
        "Apple SD Gothic Neo",
        "Malgun Gothic",
        "Noto Sans KR",
        "system-ui",
        "sans-serif",
      ],
      mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"],
    },
    extend: {
      borderRadius: { DEFAULT: "8px" },
      fontSize: {
        body: ["1rem", { lineHeight: "1.6" }],
        cell: ["0.9375rem", { lineHeight: "1.5" }],
        head: ["0.8125rem", { lineHeight: "1.4", fontWeight: "600" }],
      },
      // 간격은 기본 4px 배수를 유지한다. 터치 대상·그리드 행은 44px(= 기본 spacing 11).
      spacing: { touch: "44px", row: "44px" },
      // 본문 최대 폭(디자인 제안서 2절): 768~1023px는 720px 중앙, 1024px 이상은 1200px
      maxWidth: { reading: "720px", page: "1200px" },
      // 두 칸의 왼쪽 목록과 표 오른쪽의 쓰기 칸(ADR 0040 3절)
      width: { "pane-list": "320px", "pane-write": "384px" },
    },
  },
} satisfies Config;

export default config;
