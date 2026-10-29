import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// 이슈 #17: 고정 포트(3000·3443·54329)와 reuseExistingServer 때문에 다른 worktree의 서버·DB, 중단된 실행이 남긴 서버를
// 재사용하거나 포트 점유로 정지했다. 포트는 scripts/e2e.ts가 실행마다 골라 환경변수로 넘기고, 서버는 그 스크립트가 소유한다.
describe("E2E 하네스 설정", () => {
  test.each(["playwright.config.ts", "tests/e2e/support/global-setup.ts", "tests/e2e/support/https-proxy.ts"])(
    "%s에 고정 포트가 없다",
    (path) => {
      expect(read(path)).not.toMatch(/\b(3000|3443|54329)\b/);
    },
  );

  test("남의 서버를 재사용하지 않는다(reuseExistingServer·webServer 없음)", () => {
    const config = read("playwright.config.ts").replace(/\/\/.*$/gm, ""); // 설명 주석은 제외
    expect(config).not.toMatch(/reuseExistingServer/);
    expect(config).not.toMatch(/webServer\s*:/);
  });
});
