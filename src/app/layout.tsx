import type { Metadata, Viewport } from "next";
// Pretendard 가변 글꼴(SIL OFL 1.1) 자체 호스팅: npm 패키지(정확한 버전 고정)의 woff2를 빌드가 앱과 함께 내보낸다. 외부 CDN을 쓰지 않는다.
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "classroom", template: "%s · classroom" },
  description: "2027학년도 교과 수업 운영 사이트",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
