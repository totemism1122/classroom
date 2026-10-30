import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // forbidden() + forbidden.tsx로 "내 강좌가 아님·owner 아님"을 로그인 리다이렉트가 아닌 403 안내 화면으로 보여 준다(ADR 0016).
  experimental: { authInterrupts: true },
};

export default nextConfig;
