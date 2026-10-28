import { startTestDb } from "../support/test-db";

// vitest db 프로젝트용: 임시 PostgreSQL을 띄우고 주소를 DATABASE_URL로 넣는다. 종료 함수를 돌려준다.
export default async function setup() {
  const db = await startTestDb();
  process.env.DATABASE_URL = db.url;
  return db.stop;
}
