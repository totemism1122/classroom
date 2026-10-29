import { expect, test } from "vitest";

// 일부러 실패한다. vitest.failing.config.ts로만 실행되며 기본 스위트에는 포함되지 않는다.
test("의도된 실패", () => {
  expect(process.env.DATABASE_URL).toBeTruthy(); // globalSetup이 임시 PG를 띄웠는지
  expect(1).toBe(2);
});
