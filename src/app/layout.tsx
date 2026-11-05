import type { Metadata, Viewport } from "next";
// Pretendard 가변 글꼴(SIL OFL 1.1) 자체 호스팅: npm 패키지(정확한 버전 고정)의 woff2를 빌드가 앱과 함께 내보낸다. 외부 CDN을 쓰지 않는다.
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "classroom", template: "%s · classroom" },
  description: "2027학년도 교과 수업 운영 사이트",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

// 요청마다 nonce가 다른 CSP(src/proxy.ts, ADR 0019)는 빌드 때 미리 만든 정적 페이지에는 붙일 수 없다(스크립트에 nonce가 없어 실행이 막힌다).
// 모든 페이지(404 포함)를 요청 시점에 렌더하게 루트에서 고정한다.
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
