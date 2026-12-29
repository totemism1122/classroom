import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  // dangerouslySetInnerHTML은 서버가 정화한 HTML을 받는 RenderedHtml 한 곳뿐이다(ADR 0018 7절, tests/unit/inner-html-static.test.ts)
  { rules: { "react/no-danger": "error" } },
  { files: ["src/components/problems/rendered-html.tsx"], rules: { "react/no-danger": "off" } },
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", "src/generated/**", "playwright-report/**", "test-results/**", "tests/container/*.cjs"]),
]);
