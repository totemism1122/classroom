import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // forbidden() + forbidden.tsx로 "내 강좌가 아님·owner 아님"을 로그인 리다이렉트가 아닌 403 안내 화면으로 보여 준다(ADR 0016).
  experimental: { authInterrupts: true },
  // exceljs는 번들에 넣지 않고 node_modules에서 require한다. exceljs가 쓰는 unzipper 0.12(GHSA-2756-j7rr-9464 패치판)는 설치하지 않는 선택 의존성
  // @aws-sdk/client-s3를 함수 안에서 require하는데, 번들러는 이것을 풀지 못해 빌드가 실패한다.
  serverExternalPackages: ["exceljs"],
};

export default nextConfig;
