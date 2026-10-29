import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "..", "..");

// 이슈 #21: embedded-postgres의 async-exit-hook이 beforeExit에서 process.exit(0)을 불러
// vitest가 정한 종료 코드 1을 덮어썼다. db 테스트가 실패해도 CI가 초록이 되는 문제였다.
test("db 프로젝트와 같은 globalSetup으로 실패하는 테스트를 돌리면 종료 코드가 0이 아니다", () => {
  // 바깥 vitest의 워커 환경을 물려받으면 안쪽 vitest가 오작동한다.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VITEST") || key === "NODE_OPTIONS") delete env[key];
  }
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--config", "tests/self-check/vitest.failing.config.ts"],
    { cwd: root, env, encoding: "utf8", timeout: 300_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`;

  expect(output, "의도된 실패가 실제로 실행돼야 한다").toMatch(/1 failed/);
  expect(result.status, output).not.toBe(0);
  expect(result.status, output).not.toBeNull();
}, 360_000);
