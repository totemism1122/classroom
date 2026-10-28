import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations", seed: "tsx --env-file-if-exists=.env scripts/seed.ts" },
  datasource: {
    // generate는 DB 연결이 필요 없으므로 빈 값을 허용한다. migrate는 값이 없으면 연결 오류로 실패한다.
    url: process.env.DATABASE_URL ?? "",
  },
});
