import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "classroom",
  description: "2027학년도 교과 수업 운영 사이트",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
