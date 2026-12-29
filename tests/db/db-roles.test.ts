import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { TEST_APP_DB_PASSWORD, TEST_SESSION_SECRET, TEST_WORKER_DB_PASSWORD } from "../support/test-secrets";
import { createTestDb } from "./helpers";

// app·worker의 DB 계정 분리(ADR 0030, 이슈 198). 기대값은 여기에 따로 적는다(구현의 권한 목록을 가져다 쓰지 않는다).
// 권한은 DB 단위이고 다른 시험 파일이 superuser 한 DB를 나눠 쓰므로, 이 파일은 같은 클러스터에 자기 DB를 만든다(역할은 클러스터 전체에 하나다).
const root = join(import.meta.dirname, "..", "..");
const APP = "classroom_app";
const WORKER = "classroom_worker";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const OWNER_URL = process.env.DATABASE_URL!; // 시험이 뒤에서 DATABASE_URL을 바꾸므로 먼저 잡아 둔다
const DB = `roles_${Math.random().toString(36).slice(2, 8)}`;
const urlFor = (database: string, user?: string, password?: string) => {
  const url = new URL(OWNER_URL);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = password!;
  }
  return url.toString();
};
const ownerUrl = () => urlFor(DB);
const appUrl = (database = DB) => urlFor(database, APP, TEST_APP_DB_PASSWORD);
const workerUrl = (database = DB) => urlFor(database, WORKER, TEST_WORKER_DB_PASSWORD);

const clients: PrismaClient[] = [];
const clientFor = (url: string) => {
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  clients.push(client);
  return client;
};

const node = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
const passwords = { APP_DB_PASSWORD: TEST_APP_DB_PASSWORD, WORKER_DB_PASSWORD: TEST_WORKER_DB_PASSWORD };
const migrate = (url: string) => {
  const prisma = node([join(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], { DATABASE_URL: url });
  expect(prisma.status, prisma.stderr).toBe(0);
  const boss = node(["--import", "tsx", "scripts/pgboss-migrate.ts"], { DATABASE_URL: url });
  expect(boss.status, boss.stderr + boss.stdout).toBe(0);
};
const applyRoles = (url: string, env: Record<string, string> = {}) => node(["--import", "tsx", "scripts/db-roles.ts"], { DATABASE_URL: url, ...passwords, ...env });
const applyRolesOk = (url: string) => {
  const result = applyRoles(url);
  expect(result.status, result.stderr + result.stdout).toBe(0);
};

let admin: PrismaClient;
let owner: PrismaClient;
let app: PrismaClient;
let worker: PrismaClient;
let filesDir: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-roles-"));
  admin = createTestDb();
  await admin.$executeRawUnsafe(`CREATE DATABASE ${DB} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
  migrate(ownerUrl());
  applyRolesOk(ownerUrl());
  owner = clientFor(ownerUrl());
  app = clientFor(appUrl());
  worker = clientFor(workerUrl());
}, 180_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.$disconnect()));
  await admin?.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin?.$disconnect();
  if (filesDir) rmSync(filesDir, { recursive: true, force: true });
});

// ---- 카탈로그에서 실제 권한을 읽는다 ----
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const BY_COLUMN = new Set(["SELECT", "INSERT", "UPDATE", "REFERENCES"]);

/** `스키마.표` → "DELETE SELECT(a,b)" 형태. 권한이 하나도 없는 표는 빠진다. */
async function tableGrants(client: PrismaClient, role: string): Promise<Record<string, string>> {
  const columns = await client.$queryRawUnsafe<{ tbl: string; col: string }[]>(
    `SELECT n.nspname || '.' || c.relname AS tbl, a.attname::text AS col
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname IN ('public', 'pgboss') AND c.relkind IN ('r', 'p', 'v', 'm')`,
  );
  const result: Record<string, string[]> = {};
  for (const privilege of PRIVILEGES) {
    const whole = await client.$queryRawUnsafe<{ tbl: string }[]>(
      `SELECT n.nspname || '.' || c.relname AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'pgboss') AND c.relkind IN ('r', 'p', 'v', 'm') AND has_table_privilege('${role}', c.oid, '${privilege}')`,
    );
    const full = new Set(whole.map((r) => r.tbl));
    for (const tbl of full) (result[tbl] ??= []).push(privilege);
    if (!BY_COLUMN.has(privilege)) continue;
    const partial: Record<string, string[]> = {};
    const granted = await client.$queryRawUnsafe<{ tbl: string; col: string }[]>(
      `SELECT n.nspname || '.' || c.relname AS tbl, a.attname::text AS col
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname IN ('public', 'pgboss') AND c.relkind IN ('r', 'p', 'v', 'm') AND has_column_privilege('${role}', c.oid, a.attnum, '${privilege}')`,
    );
    for (const { tbl, col } of granted) if (!full.has(tbl)) (partial[tbl] ??= []).push(col);
    for (const [tbl, cols] of Object.entries(partial)) (result[tbl] ??= []).push(`${privilege}(${cols.sort().join(",")})`);
  }
  expect(columns.length).toBeGreaterThan(0);
  return Object.fromEntries(Object.entries(result).map(([tbl, list]) => [tbl, list.sort().join(" ")]));
}

const DML = "DELETE INSERT SELECT UPDATE";
const PGBOSS_TABLES = ["instance", "job", "job_common", "job_dependency", "queue", "queue_stats", "schedule", "subscription", "version", "warning"];
const pgbossExpected = () => Object.fromEntries(PGBOSS_TABLES.map((name) => [`pgboss.${name}`, DML]));
const publicTables = async () =>
  (await owner.$queryRawUnsafe<{ tablename: string }[]>(`SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`)).map((r) => r.tablename);

const WORKER_PUBLIC: Record<string, string> = {
  "public.file_blobs": "DELETE SELECT UPDATE(preview_key,status)",
  "public.material_files": "SELECT(blob_id)",
  "public.problem_images": "SELECT(blob_id,field,problem_id)",
  "public.problems": "SELECT UPDATE(answer_html,body_html,render_version,solution_html)",
  "public.materials": "SELECT UPDATE(body_html,render_version,updated_at)",
  "public.entry_attachments": "SELECT(id,storage_key)",
  "public.audit_log": "DELETE INSERT SELECT(created_at,id)",
  "public.notifications": "DELETE SELECT(created_at,id,read_at)",
  "public.ai_messages": "DELETE SELECT(created_at,id,thread_id)",
  "public.ai_threads": "DELETE SELECT(created_at,id)",
};

async function expectDesignedGrants(client: PrismaClient) {
  expect(await tableGrants(client, APP)).toEqual({ ...Object.fromEntries((await publicTables()).map((t) => [`public.${t}`, DML])), ...pgbossExpected() });
  expect(await tableGrants(client, WORKER)).toEqual({ ...WORKER_PUBLIC, ...pgbossExpected() });
}

async function expectWorkerReadsNoStudentData(client: PrismaClient) {
  // 학생을 직접·간접으로 가리키는 표(student_id 열, students로 이어지는 외래키)와 students, audit_log. 새 학생 표는 자동으로 들어온다.
  const tables = await client.$queryRawUnsafe<{ tbl: string }[]>(`
    WITH RECURSIVE refs(oid) AS (
      SELECT 'public.students'::regclass::oid
      UNION SELECT c.conrelid FROM pg_constraint c JOIN refs r ON c.confrelid = r.oid WHERE c.contype = 'f')
    SELECT relname::text AS tbl FROM pg_class WHERE oid IN (SELECT oid FROM refs)
    UNION SELECT table_name::text FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'student_id'
    UNION SELECT 'audit_log'`);
  const names = tables.map((r) => r.tbl);
  expect(names).toEqual(expect.arrayContaining(["students", "sheet_entries", "sheet_entry_versions", "cell_notes", "sessions", "remember_tokens", "entry_attachments", "ai_threads", "ai_messages"]));
  const readable: Record<string, string[]> = {};
  for (const name of names) {
    const rows = await client.$queryRawUnsafe<{ col: string }[]>(
      `SELECT attname::text AS col FROM pg_attribute WHERE attrelid = 'public.${name}'::regclass AND attnum > 0 AND NOT attisdropped
       AND has_column_privilege('${WORKER}', attrelid, attnum, 'SELECT') ORDER BY attname`,
    );
    if (rows.length > 0) readable[name] = rows.map((r) => r.col);
  }
  expect(readable).toEqual({
    ai_messages: ["created_at", "id", "thread_id"],
    ai_threads: ["created_at", "id"],
    audit_log: ["created_at", "id"],
    entry_attachments: ["id", "storage_key"],
    notifications: ["created_at", "id", "read_at"],
  });
}

describe("권한 (scripts/db-roles.ts)", () => {
  it("worker가 읽을 수 있는 학생 표의 열은 정해 둔 것뿐이다", async () => {
    await expectWorkerReadsNoStudentData(owner);
  });

  it("두 계정의 표·열 권한이 설계와 같다", async () => {
    await expectDesignedGrants(owner);
  });

  it("함수·스키마·DB 권한: 정리 함수는 worker만 실행하고 누구도 객체를 만들지 못한다", async () => {
    const [row] = await owner.$queryRawUnsafe<Record<string, boolean>[]>(`SELECT
      has_schema_privilege('${APP}', 'public', 'CREATE') OR has_schema_privilege('${APP}', 'pgboss', 'CREATE') AS app_create,
      has_schema_privilege('${WORKER}', 'public', 'CREATE') OR has_schema_privilege('${WORKER}', 'pgboss', 'CREATE') AS worker_create,
      has_database_privilege('${APP}', current_database(), 'CREATE') OR has_database_privilege('${APP}', current_database(), 'TEMPORARY') AS app_db,
      has_database_privilege('${WORKER}', current_database(), 'CREATE') OR has_database_privilege('${WORKER}', current_database(), 'TEMPORARY') AS worker_db,
      EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) a WHERE d.datname = current_database() AND a.grantee = 0) AS public_db,
      EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'pgboss'::regnamespace AND prosecdef) AS pgboss_definer`);
    expect(row).toEqual({ app_create: false, worker_create: false, app_db: false, worker_db: false, public_db: false, pgboss_definer: false });
    const functions = await owner.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT p.proname::text AS name, p.prosecdef, p.proconfig,
        has_function_privilege('${WORKER}', p.oid, 'EXECUTE') AS worker_exec,
        has_function_privilege('${APP}', p.oid, 'EXECUTE') AS app_exec,
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_exec
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'cleanup\\_%' ORDER BY p.proname`);
    const fn = { prosecdef: true, proconfig: ["search_path=public, pg_temp"], worker_exec: true, app_exec: false, public_exec: false };
    expect(functions).toEqual(["cleanup_ended_remember_tokens", "cleanup_ended_sessions", "cleanup_orphan_attachments", "cleanup_stale_login_attempts"].map((name) => ({ name, ...fn })));
  });

  it("역할 속성은 로그인뿐이고 다른 역할에 속하지 않는다", async () => {
    const roles = await owner.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT rolname::text, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname IN ('${APP}', '${WORKER}') ORDER BY rolname`,
    );
    const plain = { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolcanlogin: true };
    expect(roles).toEqual([{ rolname: APP, ...plain }, { rolname: WORKER, ...plain }]);
    const members = await owner.$queryRawUnsafe(`SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname IN ('${APP}', '${WORKER}')`);
    expect(members).toEqual([]);
  });

  it("다시 돌리면 더 준 권한·속성·소속이 사라진다", async () => {
    await owner.$executeRawUnsafe(`GRANT SELECT ON students TO ${WORKER}`);
    await owner.$executeRawUnsafe(`GRANT TRUNCATE ON students TO ${APP}`);
    await owner.$executeRawUnsafe(`GRANT pg_execute_server_program TO ${WORKER}`);
    await owner.$executeRawUnsafe(`ALTER ROLE ${APP} CREATEDB`);
    applyRolesOk(ownerUrl());
    await expectDesignedGrants(owner);
    const [row] = await owner.$queryRawUnsafe<{ member: boolean; createdb: boolean }[]>(
      `SELECT pg_has_role('${WORKER}', 'pg_execute_server_program', 'MEMBER') AS member, rolcreatedb AS createdb FROM pg_roles WHERE rolname = '${APP}'`,
    );
    expect(row).toEqual({ member: false, createdb: false });
  });

  it.each([
    ["APP_DB_PASSWORD", ""],
    ["WORKER_DB_PASSWORD", ""],
    ["APP_DB_PASSWORD", "has@sign"], // compose가 URL로 조립하므로 URL에 그대로 못 쓰는 글자는 거부한다
  ])("%s=%j이면 실패하고 값을 출력하지 않는다", (key, value) => {
    const result = applyRoles(ownerUrl(), { [key]: value });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(key);
    if (value) expect(result.stderr + result.stdout).not.toContain(value);
  });

  // 정리 함수의 24시간 제한과 저장 시각(시간대 표시 없는 UTC)은 DB 시간대가 UTC여야 맞는다.
  it("DB 시간대를 UTC로 고정한다", async () => {
    await owner.$executeRawUnsafe(`ALTER DATABASE ${DB} SET timezone TO 'Asia/Seoul'`);
    applyRolesOk(ownerUrl());
    for (const url of [ownerUrl(), appUrl(), workerUrl()]) {
      const fresh = clientFor(url); // DB 설정은 새 접속부터 적용된다
      expect(await fresh.$queryRawUnsafe(`SELECT current_setting('timezone') AS tz`)).toEqual([{ tz: "UTC" }]);
    }
  });

  it("도중에 실패하면 이전 권한이 그대로다(한 트랜잭션)", async () => {
    await owner.$executeRawUnsafe(`GRANT SELECT ON students TO ${WORKER}`); // 다시 주기가 성공했다면 사라질 표지
    await owner.$executeRawUnsafe(`ALTER TABLE pgboss.queue DROP CONSTRAINT queue_shared_table_only`);
    await owner.$executeRawUnsafe(
      `INSERT INTO pgboss.queue (name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds, retention_seconds, deletion_seconds, warning_queued, partition, table_name)
       VALUES ('bad', 'standard', 0, 0, false, 1, 1, 1, 0, false, 'other')`,
    );
    try {
      expect(applyRoles(ownerUrl()).status).not.toBe(0);
      expect((await tableGrants(owner, WORKER))["public.students"]).toBe("SELECT");
    } finally {
      await owner.$executeRawUnsafe(`DELETE FROM pgboss.queue WHERE name = 'bad'`);
      applyRolesOk(ownerUrl());
    }
    await expectDesignedGrants(owner);
  });

  it("뒤에 더한 public 표는 app에만 열린다", async () => {
    await owner.$executeRawUnsafe(`CREATE TABLE later_table (id int PRIMARY KEY, student_id uuid)`);
    try {
      expect((await tableGrants(owner, APP))["public.later_table"]).toBe(DML);
      expect((await tableGrants(owner, WORKER))["public.later_table"]).toBeUndefined();
    } finally {
      await owner.$executeRawUnsafe(`DROP TABLE later_table`);
    }
  });
});

describe("거부 확인", () => {
  const denied = (client: PrismaClient, sql: string) => expect(client.$executeRawUnsafe(sql), sql).rejects.toThrow(/permission denied|must be (superuser|owner|a member)|to COPY to or from|violates check constraint/i);

  it("worker는 서버 명령·서버 파일·학생 자료를 쓰지 못한다", async () => {
    await denied(worker, `COPY (SELECT 1) TO PROGRAM 'true'`);
    await denied(worker, `COPY file_blobs (id) FROM PROGRAM 'true'`);
    await denied(worker, `SELECT pg_read_file('PG_VERSION')`);
    await denied(worker, `SELECT * FROM students`);
    await denied(worker, `SELECT * FROM sheet_entries`);
    await denied(worker, `SELECT data_json FROM sheet_entry_versions`);
    await denied(worker, `SELECT token_hash FROM sessions`);
    await denied(worker, `SELECT id, expires_at FROM sessions`);
    await denied(worker, `SELECT selector FROM remember_tokens`);
    await denied(worker, `SELECT id, expires_at FROM remember_tokens`);
    await denied(worker, `DELETE FROM sessions`);
    await denied(worker, `DELETE FROM remember_tokens`);
    await denied(worker, `SELECT id, window_started_at, locked_until FROM login_attempts`);
    await denied(worker, `DELETE FROM login_attempts`);
    await denied(worker, `UPDATE login_attempts SET fail_count = 0`);
    await denied(worker, `SELECT key FROM login_attempts`);
    await denied(worker, `UPDATE sessions SET revoked_at = NULL`);
    await denied(worker, `UPDATE file_blobs SET original_name = 'x'`);
    await denied(worker, `TRUNCATE audit_log`);
    await denied(worker, `SELECT * FROM _prisma_migrations`);
    await denied(worker, `CREATE TABLE public.w (id int)`);
    await denied(worker, `CREATE TEMP TABLE w (id int)`);
    await denied(worker, `ALTER ROLE ${WORKER} SUPERUSER`);
  });

  it("worker는 큐 스키마를 만들거나 바꾸지 못한다", async () => {
    await denied(worker, `CREATE TABLE pgboss.w (id int)`);
    await denied(worker, `CREATE TRIGGER t BEFORE INSERT ON pgboss.job FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`);
    await denied(worker, `INSERT INTO pgboss.bam (name, version, table_name, command) VALUES ('x', 1, 'job_common', 'SELECT 1')`);
    await denied(worker, `SELECT * FROM pgboss.bam`);
    const insertQueue = (table: string, partition: boolean) =>
      `INSERT INTO pgboss.queue (name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds, retention_seconds, deletion_seconds, warning_queued, partition, table_name)
       VALUES ('evil', 'standard', 0, 0, false, 1, 1, 1, 0, ${partition}, '${table}')`;
    await denied(worker, insertQueue("job; DROP TABLE x", false));
    await denied(worker, insertQueue("job_common", true));
    await denied(app, insertQueue("other", false));
  });

  it("app은 서버 명령·스키마 변경·TRUNCATE·정리 함수·마이그레이션 표를 쓰지 못한다", async () => {
    await denied(app, `COPY (SELECT 1) TO PROGRAM 'true'`);
    await denied(app, `COPY file_blobs (id) FROM PROGRAM 'true'`);
    await denied(app, `SELECT pg_read_file('PG_VERSION')`);
    await denied(app, `CREATE TABLE public.a (id int)`);
    await denied(app, `ALTER TABLE students ADD COLUMN x int`);
    await denied(app, `DROP TABLE students`);
    await denied(app, `TRUNCATE students`);
    await denied(app, `SELECT * FROM _prisma_migrations`);
    await denied(app, `SELECT cleanup_orphan_attachments(now())`);
    await denied(app, `SELECT cleanup_ended_sessions(now(), 1)`);
    await denied(app, `SELECT cleanup_ended_remember_tokens(now(), 1)`);
    await denied(app, `SELECT cleanup_stale_login_attempts()`);
    await denied(app, `SELECT * FROM pgboss.bam`);
  });
});

// ---- worker의 실제 함수를 worker 계정으로 ----
const storageKey = (prefix = "") => {
  const id = crypto.randomUUID();
  return `${prefix}${id.slice(0, 2)}/${id}`;
};
const writeStored = (key: string) => {
  const path = join(filesDir, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(path, old, old);
  return path;
};

async function seed() {
  const teacher = await owner.teacher.create({ data: { email: "roles@example.test", passwordHash: "x", role: "owner" } });
  const year = await owner.schoolYear.create({ data: { year: 2091, startsOn: new Date("2091-03-02"), endsOn: new Date("2092-02-28") } });
  const course = await owner.course.create({ data: { schoolYearId: year.id, teacherId: teacher.id, subject: "수학", grade: 1, classNo: 1 } });
  const student = await owner.student.create({ data: { courseId: course.id, number: 1, codeHash: "roles-hash", codeIssuedAt: new Date() } });
  const template = await owner.sheetTemplate.create({ data: { courseId: course.id, title: "t", schemaJson: { mode: "assessment", version: 1 } } });
  const entry = await owner.sheetEntry.create({ data: { templateId: template.id, studentId: student.id } });
  const unit = await owner.unit.create({ data: { courseId: course.id, chapter: "1", section: "1", title: "u" } });
  const problem = await owner.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "**굵게**" } });
  const material = await owner.material.create({ data: { courseId: course.id, category: "document", title: "m", bodyMd: "**굵게**" } });
  const blob = (over: { status?: "none" | "queued"; createdAt?: Date }) =>
    owner.fileBlob.create({
      data: { storageKey: storageKey(), originalName: "a.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 1, sha256: "0".repeat(64), createdByTeacherId: teacher.id, ...over },
    });
  const orphanBlob = await blob({ createdAt: new Date(Date.now() - 2 * DAY) });
  const queuedBlob = await blob({ status: "queued", createdAt: new Date(Date.now() - HOUR) });
  writeStored(orphanBlob.storageKey);
  writeStored(queuedBlob.storageKey);
  const attach = (createdAt: Date) =>
    owner.entryAttachment.create({
      data: { entryId: entry.id, studentId: student.id, columnKey: "photo", rowId: "r1", storageKey: storageKey("entry/"), originalName: "a.png", mime: "image/png", size: 1, sha256: "a".repeat(64), createdAt },
    });
  const oldAttachment = await attach(new Date(Date.now() - 25 * HOUR));
  const freshAttachment = await attach(new Date(Date.now() - 23 * HOUR));
  writeStored(oldAttachment.storageKey);
  const longAgo = new Date(Date.now() - 400 * DAY);
  await owner.auditLog.create({ data: { actorType: "system", action: "test.old", createdAt: longAgo } });
  await owner.loginAttempt.create({ data: { key: "roles-old", windowStartedAt: longAgo } });
  await owner.notification.create({ data: { teacherId: teacher.id, kind: "test", body: "unread", createdAt: longAgo } });
  await owner.session.create({ data: { tokenHash: "roles-old", studentId: student.id, expiresAt: longAgo } });
  await owner.rememberToken.create({ data: { studentId: student.id, selector: "roles-old", validatorHash: "v", expiresAt: longAgo, hardExpiresAt: longAgo } });
  await owner.notification.create({ data: { teacherId: teacher.id, kind: "test", body: "b", readAt: longAgo } });
  const thread = await owner.aiThread.create({ data: { courseId: course.id, studentId: student.id, createdAt: longAgo } });
  await owner.aiMessage.create({ data: { threadId: thread.id, courseId: course.id, studentId: student.id, role: "user", content: "q", createdAt: longAgo } });
  return { problem, material, orphanBlob, queuedBlob, oldAttachment, freshAttachment, thread };
}

describe("worker 계정으로 실제 정리·보존·변환·백필", () => {
  let seeded: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    seeded = await seed();
    vi.stubEnv("FILES_DIR", filesDir);
    vi.stubEnv("DATABASE_URL", workerUrl());
  });
  afterAll(async () => {
    const { db } = await import("@/lib/db");
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it("정리 함수는 미래 시각을 넘겨도 올린 지 24시간이 안 된 첨부를 지우지 못한다", async () => {
    const early = await worker.$queryRawUnsafe<{ key: string }[]>(`SELECT cleanup_orphan_attachments(now() - interval '48 hours') AS key`);
    expect(early).toEqual([]); // 호출자의 더 이른 기준은 그대로 따른다
    const rows = await worker.$queryRawUnsafe<{ key: string }[]>(`SELECT cleanup_orphan_attachments(now() + interval '10 years') AS key`);
    expect(rows).toEqual([{ key: seeded.oldAttachment.storageKey }]);
    expect(await owner.entryAttachment.count({ where: { id: seeded.freshAttachment.id } })).toBe(1);
  });

  it("변환·정리·보존·백필이 모두 권한 오류 없이 돈다", async () => {
    const errors = vi.spyOn(console, "error");
    const { convertBlob } = await import("../../worker/src/convert-job");
    const { runMaintenance } = await import("../../worker/src/maintenance");
    const { createWorkerBoss, startWorker } = await import("../../worker/src/queue");
    const { pruneRetention } = await import("../../worker/src/retention");
    const { backfillRenders } = await import("@/modules/problems/render-backfill");

    expect(await convertBlob(seeded.queuedBlob.id, async ({ outDir }) => {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, "input.pdf"), "%PDF-1.4\n");
    })).toBe("ready");

    const boss = createWorkerBoss(workerUrl());
    boss.on("error", (error) => console.error(error));
    await boss.start();
    try {
      await startWorker(boss, { converter: async () => {} });
      await boss.supervise();
      await runMaintenance(boss);
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
    expect(await pruneRetention()).toEqual({ audit: 1, notifications: 1, unread_notifications: 1, sessions: 1, remember_tokens: 1, login_attempts: 1, ai_messages: 1, ai_threads: 1 });
    expect(await backfillRenders()).toEqual({ problems: 1, materials: 1, failed: 0 });

    expect(errors.mock.calls).toEqual([]);
    errors.mockRestore();
    expect(await owner.fileBlob.count({ where: { id: seeded.orphanBlob.id } })).toBe(0);
    expect(existsSync(join(filesDir, seeded.oldAttachment.storageKey))).toBe(false); // 첨부 고아 파일 정리
    expect(await owner.auditLog.count({ where: { action: "audit.prune" } })).toBe(1);
    expect((await owner.problem.findUniqueOrThrow({ where: { id: seeded.problem.id } })).bodyHtml).toContain("<strong>");
    expect((await owner.material.findUniqueOrThrow({ where: { id: seeded.material.id } })).bodyHtml).toContain("<strong>");
  }, 120_000);

  it("만료(300초)를 넘긴 active 변환 작업은 retry가 된다(죽은 worker가 쥔 작업)", async () => {
    const { createWorkerBoss } = await import("../../worker/src/queue");
    const { CONVERT_QUEUE, CONVERT_QUEUE_OPTIONS } = await import("@/modules/files/convert-queue");
    const boss = createWorkerBoss(workerUrl());
    boss.on("error", (error) => console.error(error));
    await boss.start();
    try {
      await boss.createQueue(CONVERT_QUEUE, CONVERT_QUEUE_OPTIONS);
      await owner.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = '${CONVERT_QUEUE}'`);
      await boss.send(CONVERT_QUEUE, { blobId: seeded.queuedBlob.id });
      const [job] = await boss.fetch(CONVERT_QUEUE);
      await owner.$executeRawUnsafe(`UPDATE pgboss.job SET started_on = now() - interval '301 seconds' WHERE id = '${job.id}'`);
      // 앞선 시험의 감시 시각이 남아 있으면 감시 간격 안이라 이 큐를 건너뛴다.
      await owner.$executeRawUnsafe(`UPDATE pgboss.queue SET monitor_on = NULL, monitor_claim_on = NULL WHERE name = '${CONVERT_QUEUE}'`);
      await boss.supervise();
      expect(await owner.$queryRawUnsafe(`SELECT state::text AS state FROM pgboss.job WHERE id = '${job.id}'`)).toEqual([{ state: "retry" }]);
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  });

  it.each([
    ["cleanup_ended_sessions", "session"],
    ["cleanup_ended_remember_tokens", "rememberToken"],
  ] as const)("%s는 어떤 인자로도 살아 있거나 끝난 지 30일이 안 된 행을 지우지 않는다", async (fn, table) => {
    const student = await owner.student.findFirstOrThrow();
    const at = (days: number) => new Date(Date.now() + days * DAY);
    const make = (expiresAt: Date, revokedAt: Date | null = null) =>
      table === "session"
        ? owner.session.create({ data: { tokenHash: crypto.randomUUID(), studentId: student.id, expiresAt, revokedAt } })
        : owner.rememberToken.create({ data: { studentId: student.id, selector: crypto.randomUUID(), validatorHash: "v", expiresAt, hardExpiresAt: at(90), revokedAt } });
    const ids = async () => (await (table === "session" ? owner.session : (owner.rememberToken as unknown as typeof owner.session)).findMany({ select: { id: true } })).map((r) => r.id);
    const kept = [await make(at(1)), await make(at(-29)), await make(at(1), at(-29))];
    const ended = [await make(at(-31)), await make(at(1), at(-31))];
    const call = async (cutoff: string, limit: string) => (await worker.$queryRawUnsafe<{ n: number }[]>(`SELECT ${fn}(${cutoff}, ${limit}) AS n`))[0].n;

    expect(await call("now() - interval '60 days'", "100")).toBe(0); // 호출자의 더 이른 기준은 그대로 따른다
    expect(await call("now() + interval '10 years'", "1")).toBe(1); // 묶음 크기
    for (const [cutoff, limit] of [["'infinity'", "NULL"], ["NULL", "NULL"], ["now() + interval '10 years'", "-1"]]) await call(cutoff, limit).catch(() => {});
    const left = await ids();
    expect(left).toEqual(expect.arrayContaining(kept.map((r) => r.id)));
    for (const row of ended) expect(left).not.toContain(row.id);
  });
});

describe("app 계정의 큐", () => {
  afterAll(() => vi.unstubAllEnvs());

  const stopSender = async () => {
    const holder = globalThis as { convertBoss?: Promise<PgBoss> };
    if (holder.convertBoss) await (await holder.convertBoss).stop({ graceful: true, timeout: 10_000 });
    delete holder.convertBoss;
  };
  const plantBam = () =>
    owner.$executeRawUnsafe(
      `INSERT INTO pgboss.bam (name, version, table_name, command) VALUES ('planted', 1, 'job_common', 'CREATE TABLE public.bam_ran (id int)')`,
    );
  const bamState = async () => ({
    status: (await owner.$queryRawUnsafe<{ status: string }[]>(`SELECT status FROM pgboss.bam`)).map((r) => r.status),
    ran: (await owner.$queryRawUnsafe<{ t: string | null }[]>(`SELECT to_regclass('public.bam_ran')::text AS t`))[0].t,
  });

  it("app 설정의 PgBoss가 작업을 넣는다", async () => {
    vi.stubEnv("DATABASE_URL", appUrl());
    const { enqueueConvert } = await import("@/modules/files/convert-queue");
    const blobId = crypto.randomUUID();
    await enqueueConvert(blobId);
    await stopSender();
    const jobs = await owner.$queryRawUnsafe(`SELECT 1 FROM pgboss.job WHERE singleton_key = '${blobId}'`);
    expect(jobs).toHaveLength(1);
  });

  // 소유자 접속으로 띄워 migrate 옵션만 본다: 계정 권한이 막아 주지 않아도 app·worker 설정의 PgBoss는 bam의 SQL을 실행하지 않는다.
  it.each(["app", "worker"])("심어 둔 bam 행을 %s 설정의 PgBoss가 실행하지 않는다", async (which) => {
    await owner.$executeRawUnsafe(`DELETE FROM pgboss.bam`);
    await owner.$executeRawUnsafe(`DROP TABLE IF EXISTS public.bam_ran`); // 앞 경우의 결과가 섞이지 않게
    await plantBam();
    // pg-boss는 version.bam_on으로 실행 간격을 둔다. 앞선 시험이 남긴 값을 지워야 migrate 옵션이 켜진 인스턴스가 바로 실행한다.
    await owner.$executeRawUnsafe(`UPDATE pgboss.version SET bam_on = NULL`);
    vi.stubEnv("DATABASE_URL", ownerUrl());
    if (which === "app") {
      const { enqueueConvert } = await import("@/modules/files/convert-queue");
      await enqueueConvert(crypto.randomUUID());
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await stopSender();
    } else {
      const { createWorkerBoss } = await import("../../worker/src/queue");
      const boss = createWorkerBoss(ownerUrl());
      await boss.start();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
    expect(await bamState()).toEqual({ status: ["pending"], ran: null });
  });
});

// ---- worker 프로세스 시작 ----
/** worker/src/index.ts를 띄워 `worker ready`가 찍히거나 끝날 때까지의 출력과 종료 코드. */
function startWorkerProcess(url: string): Promise<{ output: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "worker/src/index.ts"], { cwd: root, env: { ...process.env, DATABASE_URL: url, FILES_DIR: filesDir } });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("worker ready")) child.kill("SIGKILL");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("close", (code) => resolve({ output, code }));
  });
}

describe("worker 시작 검사", () => {
  it("권한이 갖춰지면 ready를 찍는다", async () => {
    const { output } = await startWorkerProcess(workerUrl());
    expect(output).toContain("worker ready");
  }, 60_000);

  it.each([
    ["표 권한", `REVOKE DELETE ON audit_log FROM ${WORKER}`, "public.audit_log"],
    ["열 권한", `REVOKE UPDATE (preview_key) ON file_blobs FROM ${WORKER}`, "preview_key"],
    ["함수 권한", `REVOKE EXECUTE ON FUNCTION cleanup_orphan_attachments(timestamptz) FROM ${WORKER}`, "cleanup_orphan_attachments"],
    ["세션 정리 함수 권한", `REVOKE EXECUTE ON FUNCTION cleanup_ended_sessions(timestamptz, int) FROM ${WORKER}`, "cleanup_ended_sessions"],
    ["큐 권한", `REVOKE INSERT ON pgboss.schedule FROM ${WORKER}`, "pgboss.schedule"],
  ])("%s이 하나라도 없으면 이유를 남기고 종료한다", async (_label, revoke, mention) => {
    await owner.$executeRawUnsafe(revoke);
    try {
      const { output, code } = await startWorkerProcess(workerUrl());
      expect(code).toBe(1);
      expect(output).toContain(mention);
      expect(output).not.toContain("worker ready");
    } finally {
      applyRolesOk(ownerUrl());
    }
  }, 60_000);
});

// ---- 복원 흐름 ----
// pg_dump·pg_restore가 필요하다. CI에는 있고(ci.yml), 없으면 로컬에서는 건너뛴다.
const pgTools = ["pg_dump", "pg_restore"].every((tool) => spawnSync(tool, ["--version"]).status === 0);

describe("복원 뒤 권한 다시 주기", () => {
  it.skipIf(!process.env.CI)("CI에는 pg_dump·pg_restore가 있다", () => {
    expect(pgTools).toBe(true);
  });

  const restored = `${DB}_restored`;
  afterAll(async () => {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${restored} WITH (FORCE)`);
  });

  it.skipIf(!pgTools).each(["새 DB", "--clean"])(
    "%s에 --no-privileges로 복원하면 worker는 시작하지 못하고, db-roles를 다시 돌리면 설계대로 된다",
    async (mode) => {
      const dump = join(filesDir, "db.dump");
      expect(spawnSync("pg_dump", ["-Fc", "--exclude-schema=pgboss", "-f", dump, "--dbname", ownerUrl()]).status).toBe(0);
      if (mode === "새 DB") {
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${restored} WITH (FORCE)`);
        await admin.$executeRawUnsafe(`CREATE DATABASE ${restored} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
      }
      const clean = mode === "--clean" ? ["--clean", "--if-exists"] : [];
      const result = spawnSync("pg_restore", ["--no-owner", "--no-privileges", "--single-transaction", "--exit-on-error", ...clean, "--dbname", urlFor(restored), dump], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const before = await startWorkerProcess(workerUrl(restored));
      expect(before.code).toBe(1);
      expect(before.output).not.toContain("worker ready");
      migrate(urlFor(restored));
      applyRolesOk(urlFor(restored));
      const client = clientFor(urlFor(restored));
      await expectWorkerReadsNoStudentData(client);
      await expectDesignedGrants(client);
      expect((await startWorkerProcess(workerUrl(restored))).output).toContain("worker ready");
    },
    180_000,
  );
});

// ---- 학생 개인 삭제·내려받기(ADR 0028)의 실제 함수를 app 계정으로 ----
describe("app 계정으로 학생 삭제와 내 작성 자료 내려받기", () => {
  type Global = { prisma?: PrismaClient };

  beforeAll(() => {
    vi.stubEnv("FILES_DIR", filesDir);
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
    vi.stubEnv("DATABASE_URL", appUrl());
    vi.resetModules(); // 앞에서 worker 계정으로 만든 db 클라이언트를 버린다
    delete (globalThis as Global).prisma;
  });
  afterAll(async () => {
    const { db } = await import("@/lib/db");
    await db.$disconnect();
    delete (globalThis as Global).prisma;
    vi.unstubAllEnvs();
  });

  it("FOR KEY SHARE·FOR UPDATE, 삭제, 감사 기록 UPDATE, 내려받기 횟수 기록이 권한 오류 없이 돈다", async () => {
    const { db } = await import("@/lib/db");
    expect(await db.$queryRawUnsafe(`SELECT current_user::text AS who`)).toEqual([{ who: APP }]);
    const { makeCourse, makeSchoolYear, makeStudent, makeTeacher } = await import("./support/builders");
    const { seedAi, seedTraces, seedWork } = await import("./support/student-data");
    const { eraseStudent, reapplyErasure } = await import("@/modules/courses/erasure");
    const { myWorkXlsxResponse } = await import("@/modules/sheets/student-export");

    const teacher = await makeTeacher();
    const course = await makeCourse({ teacher, year: await makeSchoolYear({ year: 2093 }) });
    const seedOne = async (number: number) => {
      const student = await makeStudent({ course, number, status: "inactive" });
      const ids = { studentId: student.id, courseId: course.id, teacherId: teacher.id };
      const work = await seedWork(ids);
      await seedAi({ ...ids, question: "q", answer: "a" });
      await seedTraces({ ...ids, number, entryId: work.entry.id });
      return { student, work };
    };

    const kept = await seedOne(1);
    const res = await myWorkXlsxResponse(kept.student.id, course.id, new URL("http://app.test/my-work.xlsx"));
    expect(res.status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "student.self_export", actorId: kept.student.id } })).toBe(1);

    const erased = await seedOne(2);
    const confirm = erased.student.name ? `2 ${erased.student.name}` : "2";
    await eraseStudent({ teacherId: teacher.id, courseId: course.id }, erased.student.id, confirm);
    expect(await reapplyErasure(kept.student.id)).not.toBeNull();
    expect(await db.student.count({ where: { courseId: course.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { actorId: { in: [erased.student.id, kept.student.id] } } })).toBe(0);
    expect(await db.notification.count({ where: { kind: "student_erased" } })).toBe(1);
    expect(existsSync(join(filesDir, erased.work.storageKey))).toBe(false);
  }, 120_000);
});
