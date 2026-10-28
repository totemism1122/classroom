import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

// global-setup이 임시 PostgreSQL 16의 주소를 DATABASE_URL로 넣어 준다.
export function createTestDb(): PrismaClient {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL이 없습니다. tests/db/global-setup.ts가 실행되지 않았습니다.");
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}
