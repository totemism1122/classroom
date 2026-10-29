import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// 자기 검사 전용: 일부러 실패하는 db 테스트 하나를 db 프로젝트와 같은 globalSetup으로 돌린다.
// 기본 vitest.config.ts는 tests/unit·tests/db만 포함하므로 이 설정은 `pnpm test`에 섞이지 않는다.
// tests/unit/exit-code.test.ts가 자식 프로세스로 실행하고 종료 코드가 0이 아님을 단언한다.
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  resolve: {
    alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["tests/self-check/failing-db.fixture.ts"],
    globalSetup: ["tests/db/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
