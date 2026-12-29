import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// 실제 compose(db·worker·converter)를 띄우는 시험(ADR 0032). CI의 soffice 작업만 돌린다. `pnpm test`에는 들어가지 않는다.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: { environment: "node", include: ["tests/container/**/*.test.ts"], fileParallelism: false, testTimeout: 600_000, hookTimeout: 180_000, bail: 0 },
});
