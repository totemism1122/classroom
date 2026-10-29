import { runE2e } from "../tests/e2e/support/run";

// pnpm e2e: 빈 포트 선택 → 임시 DB·앱·TLS 프록시 기동과 준비 확인 → Playwright 실행 → 정리. 인자는 그대로 playwright test에 넘긴다.
// 예) pnpm e2e --project=ipad tests/e2e/smoke.spec.ts
try {
  process.exitCode = await runE2e(process.argv.slice(2));
} catch (error) {
  console.error(`\nE2E 하네스 오류: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
process.exit();
