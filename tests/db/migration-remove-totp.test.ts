import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "./helpers";

// ADR 0021의 마이그레이션(20261107090000_remove_teacher_totp) 시험. 새 DB에 모든 마이그레이션을 적용한 뒤 이전 모양(mfa_pending·totp_* 열)을 되살려 행을 넣고,
// 이 마이그레이션의 SQL을 그대로 다시 실행해 결과를 본다. 가장 중요한 조건: 진행 중이던 mfa_pending(비밀번호만 통과한) 세션 행은 정식 세션으로 승격되지 않고 지워진다.
const root = join(import.meta.dirname, "..", "..");
const MIGRATION = join(root, "prisma", "migrations", "20261107090000_remove_teacher_totp", "migration.sql");
const suffix = Math.random().toString(36).slice(2, 8);
const dbName = `mig_totp_${suffix}`;

let admin: PrismaClient;
let db: PrismaClient;

/** `--` 주석을 걷고 `;`로 끝나는 문장 단위로 자른다(이 마이그레이션에는 문자열 안의 `;`가 없다). */
function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

beforeAll(async () => {
  admin = createTestDb();
  await admin.$executeRawUnsafe(`CREATE DATABASE ${dbName} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${dbName}`;
  const migrate = spawnSync(process.execPath, [join(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: url.toString() },
  });
  expect(migrate.status, migrate.stderr).toBe(0);
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
});
afterAll(async () => {
  await db?.$disconnect();
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.$disconnect();
});

const columns = async (table: string) =>
  (await db.$queryRawUnsafe<{ column_name: string }[]>(`SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' ORDER BY column_name`)).map(
    (r) => r.column_name,
  );

describe("마이그레이션 적용 결과 (ADR 0021)", () => {
  it("새 DB: teachers에 totp_*가 없고 password_changed_at이 NOT NULL 기본값 now()이며, sessions에 mfa_pending·그 CHECK가 없다", async () => {
    const teacherColumns = await columns("teachers");
    expect(teacherColumns).toContain("password_changed_at");
    expect(teacherColumns.filter((c) => c.startsWith("totp_"))).toEqual([]);
    expect(await columns("sessions")).not.toContain("mfa_pending");
    const column = await db.$queryRaw<{ is_nullable: string; column_default: string }[]>`
      SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'teachers' AND column_name = 'password_changed_at'`;
    expect(column[0]).toEqual({ is_nullable: "NO", column_default: "now()" });
    const checks = await db.$queryRaw<{ conname: string }[]>`SELECT conname FROM pg_constraint WHERE conrelid = 'sessions'::regclass AND contype = 'c'`;
    expect(checks.map((c) => c.conname)).toEqual(["sessions_owner_exactly_one"]);
  });
});

describe("이전 모양의 데이터에 마이그레이션을 적용", () => {
  it("mfa_pending 세션 행은 지워지고 정식 세션은 남으며, password_changed_at은 totp_enabled_at(없으면 지금)으로 채워지고 totp_* 열이 사라진다", async () => {
    // 이전 모양으로 되돌린다(이 마이그레이션의 반대 순서).
    await db.$executeRawUnsafe(`ALTER TABLE teachers DROP COLUMN password_changed_at`);
    await db.$executeRawUnsafe(`ALTER TABLE teachers ADD COLUMN totp_secret_enc TEXT, ADD COLUMN totp_enabled_at TIMESTAMPTZ(3), ADD COLUMN totp_pending_secret_enc TEXT`);
    await db.$executeRawUnsafe(`ALTER TABLE sessions ADD COLUMN mfa_pending BOOLEAN NOT NULL DEFAULT false`);
    await db.$executeRawUnsafe(`ALTER TABLE sessions ADD CONSTRAINT sessions_mfa_requires_teacher CHECK (NOT "mfa_pending" OR "teacher_id" IS NOT NULL)`);

    const enrolled = new Date("2026-10-01T03:04:05.678Z");
    const [withTotp, withoutTotp] = [crypto.randomUUID(), crypto.randomUUID()];
    await db.$executeRaw`INSERT INTO teachers (id, email, password_hash, totp_secret_enc, totp_enabled_at) VALUES (${withTotp}::uuid, 'mig-a@example.test', 'x', 'v1.enc', ${enrolled})`;
    await db.$executeRaw`INSERT INTO teachers (id, email, password_hash) VALUES (${withoutTotp}::uuid, 'mig-b@example.test', 'x')`;
    const expires = new Date(Date.now() + 3600_000);
    const [pendingHash, fullHash, pendingHash2] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
    await db.$executeRaw`INSERT INTO sessions (token_hash, teacher_id, mfa_pending, expires_at) VALUES (${pendingHash}, ${withTotp}::uuid, true, ${expires})`;
    await db.$executeRaw`INSERT INTO sessions (token_hash, teacher_id, mfa_pending, expires_at) VALUES (${fullHash}, ${withTotp}::uuid, false, ${expires})`;
    await db.$executeRaw`INSERT INTO sessions (token_hash, teacher_id, mfa_pending, expires_at) VALUES (${pendingHash2}, ${withoutTotp}::uuid, true, ${expires})`;

    const before = Date.now();
    for (const statement of statements(readFileSync(MIGRATION, "utf8"))) await db.$executeRawUnsafe(statement);

    // 비밀번호만 통과한 세션은 어느 것도 남지 않는다(남으면 열이 사라진 뒤 정식 세션과 구별되지 않는다). 정식 세션은 그대로다.
    const remaining = await db.session.findMany({ select: { tokenHash: true } });
    expect(remaining.map((s) => s.tokenHash)).toEqual([fullHash]);

    const rows = await db.teacher.findMany({ where: { id: { in: [withTotp, withoutTotp] } }, select: { id: true, passwordChangedAt: true } });
    const changedAt = (id: string) => rows.find((r) => r.id === id)!.passwordChangedAt;
    expect(changedAt(withTotp)).toEqual(enrolled); // 이미 발급된 신뢰 표시의 tag가 그대로 유효하다
    expect(changedAt(withoutTotp).getTime()).toBeGreaterThanOrEqual(before - 5000);

    expect((await columns("teachers")).filter((c) => c.startsWith("totp_"))).toEqual([]);
    expect(await columns("sessions")).not.toContain("mfa_pending");
  });
});
