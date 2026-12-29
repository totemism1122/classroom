import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { findBash, posix } from "../support/bash";
import { SEED_NODE_ARGS } from "../support/seed-command";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { createTestDb } from "./helpers";

// 실제 age·pg_dump·pg_restore로 하는 백업·복구 검사 (이슈 #10).
// 임시 PG에 마이그레이션 + 시드 -> backup.sh(local 모드) -> 암호문에 평문이 없음 -> 새 DB에 restore.sh -> 행 수 일치.
// CI(ubuntu)에서는 도구가 반드시 있어야 하며 없으면 실패한다. 로컬에 도구가 없으면 이유를 밝히고 건너뛴다.
const root = join(import.meta.dirname, "..", "..");
const bash = findBash();
const tools = ["age", "age-keygen", "pg_dump", "pg_restore", "psql"];
const missingTools = tools.filter((tool) => spawnSync(tool, ["--version"]).error);
const unavailable = [...missingTools, ...(bash ? [] : ["bash"])];
const inCi = Boolean(process.env.CI);

describe("백업·복구 도구 확인", () => {
  it.skipIf(!inCi)("CI에는 bash·age·pg_dump가 설치되어 있다", () => {
    expect(unavailable, `CI에 필요한 도구가 없습니다: ${unavailable.join(", ")}`).toEqual([]);
  });
});

if (unavailable.length > 0 && !inCi) {
  console.warn(`[backup-restore] 건너뜀: ${unavailable.join(", ")} 없음 (CI에서는 필수, 로컬에서는 선택)`);
}

const TEST_PEPPER = "test-only-pepper-0000000000000000";

describe.skipIf(unavailable.length > 0)("backup.sh · restore.sh (age, pg_dump 실제 실행)", () => {
  let admin: PrismaClient;
  let work: string;
  let srcUrl: string;
  let dstUrl: string;
  let backupDir: string;
  let identity: string;
  let recipient: string;
  let dbBackup: string;
  let filesBackup: string;
  const clients: PrismaClient[] = [];
  const suffix = Math.random().toString(36).slice(2, 8);
  const srcName = `backup_src_${suffix}`;
  const dstName = `backup_dst_${suffix}`;

  const urlFor = (name: string) => {
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    return url.toString();
  };
  const clientFor = (url: string) => {
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    clients.push(client);
    return client;
  };
  // 운영 DB에는 worker가 만든 pg-boss 스키마(날짜별 파티션 표 포함)가 있다.
  async function startQueue(url: string) {
    const boss = new PgBoss({ connectionString: url, max: 2 });
    await boss.start();
    await boss.createQueue("backup-test");
    await boss.stop({ graceful: true });
  }
  // public 스키마 모든 테이블의 행 수. 복원본과 원본을 이 맵으로 비교한다.
  async function rowCounts(client: PrismaClient) {
    const tables = await client.$queryRawUnsafe<{ tablename: string }[]>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`);
    const counts: Record<string, number> = {};
    for (const { tablename } of tables) {
      const [row] = await client.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${tablename}"`);
      counts[tablename] = Number(row.n);
    }
    return counts;
  }
  const shell = (script: string, args: string[], env: Record<string, string>) =>
    spawnSync(bash!, [script, ...args], { cwd: root, encoding: "utf8", input: "", env: { ...process.env, ...env } });
  const restore = (args: string[], env: Record<string, string> = {}) =>
    shell("scripts/restore.sh", args, { BACKUP_MODE: "local", RESTORE_DATABASE_URL: dstUrl, ...env });

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "classroom-bkreal-"));
    backupDir = posix(join(work, "backups"));
    identity = posix(join(work, "key.txt"));
    admin = createTestDb();
    for (const name of [srcName, dstName]) {
      await admin.$executeRawUnsafe(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
    }
    srcUrl = urlFor(srcName);
    dstUrl = urlFor(dstName);

    // 실제 스키마와 시드 데이터(가상 학년도 강좌·학생 코드 해시)를 원본 DB에 넣는다.
    const migrate = spawnSync(process.execPath, [join(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: srcUrl },
    });
    expect(migrate.status, migrate.stderr).toBe(0);
    const seed = spawnSync(process.execPath, SEED_NODE_ARGS, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: srcUrl,
        CODE_PEPPER: TEST_PEPPER,
        SESSION_SECRET: TEST_SESSION_SECRET,
        FILES_DIR: join(work, "seed-files"), // 시드가 올리는 샘플 파일(아래 업로드 볼륨 대역과는 따로 둔다)
        SEED_TEACHER_PASSWORD: "test-only-teacher-password",
        SEED_CODES_PATH: join(work, "seed-codes.json"),
      },
    });
    expect(seed.status, seed.stderr + seed.stdout).toBe(0);

    await startQueue(srcUrl);

    const keygen = spawnSync("age-keygen", ["-o", identity], { encoding: "utf8" });
    expect(keygen.status, keygen.stderr).toBe(0);
    recipient = spawnSync("age-keygen", ["-y", identity], { encoding: "utf8" }).stdout.trim();
    expect(recipient).toMatch(/^age1[a-z0-9]+$/);

    // 업로드 볼륨 대역: 한글 이름 파일 하나(2단계에서 실제 파일이 들어온다).
    const filesDir = join(work, "files");
    mkdirSync(filesDir);
    writeFileSync(join(filesDir, "풀이사진.txt"), "학생 업로드 파일");

    const made = shell("scripts/backup.sh", [], {
      BACKUP_MODE: "local",
      BACKUP_AGE_RECIPIENT: recipient,
      BACKUP_DATABASE_URL: srcUrl,
      BACKUP_FILES_DIR: posix(filesDir),
      BACKUP_DIR: backupDir,
      BACKUP_OFFSITE_HOOK: "",
    });
    expect(made.status, made.stderr).toBe(0);
    const names = readdirSync(join(work, "backups")).sort();
    expect(names).toHaveLength(2);
    dbBackup = posix(join(work, "backups", names.find((n) => n.startsWith("db-"))!));
    filesBackup = posix(join(work, "backups", names.find((n) => n.startsWith("files-"))!));
  }, 180_000);

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.$disconnect()));
    for (const name of [srcName, dstName]) await admin?.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.$disconnect();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("백업 파일은 age 암호문이고 평문 SQL·시드 값이 보이지 않는다", () => {
    for (const file of [dbBackup, filesBackup]) {
      const bytes = readFileSync(file);
      expect(bytes.subarray(0, 21).toString("latin1")).toBe("age-encryption.org/v1");
      const text = bytes.toString("latin1");
      expect(text).not.toContain("CREATE TABLE");
      expect(text).not.toContain("teacher@example.test");
    }
  });

  it("files 백업 암호문에 원본 파일 이름·내용 바이트가 들어 있지 않다", () => {
    const bytes = readFileSync(filesBackup);
    expect(bytes.includes(Buffer.from("학생 업로드 파일"))).toBe(false);
    expect(bytes.includes(Buffer.from("풀이사진.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("백업 파일 권한은 소유자만 읽고 쓰는 600이다", () => {
    for (const file of [dbBackup, filesBackup]) expect(statSync(file).mode & 0o777, file).toBe(0o600);
  });

  it("잘린 암호문으로 복원하면 실패하고 대상 DB는 건드리지 않는다", async () => {
    const bytes = readFileSync(dbBackup);
    const truncated = posix(join(work, "truncated.dump.age"));
    writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const result = restore(["--yes", "--identity", identity, truncated]);
    expect(result.status).not.toBe(0);
    // 사전 복호화 확인에서 멈춘 것이어야 한다(pg_restore까지 갔다면 이 메시지가 아니다).
    expect(result.stderr).toContain("복호화할 수 없습니다");
    expect(await rowCounts(clientFor(dstUrl))).toEqual({});
  });

  it("비밀키가 없거나 다른 키로는 열리지 않고, 맞는 비밀키로는 pg_dump 형식 평문이 나온다", () => {
    const other = posix(join(work, "other.txt"));
    expect(spawnSync("age-keygen", ["-o", other]).status).toBe(0);
    expect(spawnSync("age", ["-d", "-i", other, dbBackup]).status).not.toBe(0);
    const ok = spawnSync("age", ["-d", "-i", identity, dbBackup], { maxBuffer: 64 * 1024 * 1024 });
    expect(ok.status).toBe(0);
    expect(ok.stdout.subarray(0, 5).toString("latin1")).toBe("PGDMP");
  });

  it("틀린 비밀키로 복원하면 실패하고 대상 DB는 비어 있다", async () => {
    const other = posix(join(work, "other2.txt"));
    expect(spawnSync("age-keygen", ["-o", other]).status).toBe(0);
    const result = restore(["--yes", "--identity", other, dbBackup]);
    expect(result.status).not.toBe(0);
    expect(await rowCounts(clientFor(dstUrl))).toEqual({});
  });

  it("새 DB에 복원하면 모든 테이블의 행 수가 원본과 같다", async () => {
    const files = posix(join(work, "restored-files"));
    const result = restore(["--yes", "--identity", identity, "--files", filesBackup, dbBackup], { RESTORE_FILES_DIR: files });
    expect(result.status, result.stderr).toBe(0);
    const source = await rowCounts(clientFor(srcUrl));
    expect(source.teachers, "시드가 들어갔는지").toBeGreaterThan(0);
    expect(source.students).toBeGreaterThan(0);
    expect(await rowCounts(clientFor(dstUrl))).toEqual(source);
    expect(readFileSync(join(work, "restored-files", "풀이사진.txt"), "utf8")).toBe("학생 업로드 파일");
  });

  it("이미 객체가 있는 DB에는 --clean 없이 복원이 실패하고 데이터는 그대로다", async () => {
    const before = await rowCounts(clientFor(dstUrl));
    const result = restore(["--yes", "--identity", identity, dbBackup]);
    expect(result.status).not.toBe(0);
    expect(await rowCounts(clientFor(dstUrl))).toEqual(before);
  });

  // 이슈 183: 파티션 표가 든 백업은 pg_restore --clean이 "cannot drop inherited constraint"로 실패했다(실제 장애 복구 경로).
  it("pg-boss를 쓰던 DB에 --clean으로 다시 복원할 수 있고 행 수가 그대로다", async () => {
    await startQueue(dstUrl);
    const before = await rowCounts(clientFor(dstUrl));
    const emails = async () => (await clientFor(dstUrl).$queryRawUnsafe<{ email: string }[]>(`SELECT email FROM teachers ORDER BY email`)).map((r) => r.email);
    const original = await emails();
    // 대상 DB의 내용을 바꿔 두고, --clean 복원이 백업 시점의 값으로 되돌리는지 본다.
    await clientFor(dstUrl).$executeRawUnsafe(`UPDATE teachers SET email = 'tampered-' || id`);
    expect(await emails()).not.toEqual(original);
    const result = restore(["--yes", "--clean", "--identity", identity, dbBackup]);
    expect(result.status, result.stderr).toBe(0);
    expect(await rowCounts(clientFor(dstUrl))).toEqual(before);
    expect(await emails()).toEqual(original);
  });

  // 이슈 183 리뷰: 백업 뒤에 마이그레이션이 더 적용된 DB. (가) 복원 대상 표의 고유 인덱스를 참조하면 --clean이 중간에 실패하고,
  // (나) 독립된 표만 더하면 성공한 듯 끝나고 db:deploy가 "relation already exists"로 막힌다. 둘 다 아무것도 바꾸기 전에 거부한다.
  describe("DB 스키마가 백업보다 새것일 때", () => {
    const sql = (statement: string) => clientFor(dstUrl).$executeRawUnsafe(statement);
    const markApplied = (name: string) =>
      sql(`INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, started_at, applied_steps_count) VALUES ('${name}', 'x', now(), '${name}', now(), 1)`);
    const recreateDst = async () => {
      await admin.$executeRawUnsafe(`DROP DATABASE ${dstName} WITH (FORCE)`);
      await admin.$executeRawUnsafe(`CREATE DATABASE ${dstName} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`);
    };

    it("_prisma_migrations 없이 다른 표만 있는 DB는 --clean이 바꾸지 않고 거부한다", async () => {
      await recreateDst();
      await sql("CREATE TABLE zz_only (id int)");
      const refused = restore(["--yes", "--clean", "--identity", identity, dbBackup]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("_prisma_migrations");
      expect(await rowCounts(clientFor(dstUrl))).toEqual({ zz_only: 0 });
    });

    it.each([
      ["(가) 덤프의 표를 참조하는 새 표", "ALTER TABLE sheet_entries ADD CONSTRAINT zz_uq UNIQUE (id, student_id)", "CREATE TABLE zz_new (e uuid, s uuid, FOREIGN KEY (e, s) REFERENCES sheet_entries (id, student_id))"],
      ["(나) 독립된 새 표", "SELECT 1", "CREATE TABLE zz_new (id int)"],
    ])("%s: --clean은 DB를 바꾸지 않고 거부하고, DB를 새로 만들면 복원된다", async (_label, first, second) => {
      await recreateDst();
      expect(restore(["--yes", "--identity", identity, dbBackup]).status).toBe(0);
      for (const statement of [first, second]) await sql(statement);
      await markApplied("29990101000000_newer");
      await sql(`UPDATE teachers SET email = 'after-backup-' || id`);
      const before = await rowCounts(clientFor(dstUrl));

      const refused = restore(["--yes", "--clean", "--identity", identity, dbBackup]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("29990101000000_newer");
      expect(refused.stderr).not.toContain("DB 복원 완료");
      expect(await rowCounts(clientFor(dstUrl))).toEqual(before);
      const [row] = await clientFor(dstUrl).$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM teachers WHERE email LIKE 'after-backup-%'`);
      expect(Number(row.n)).toBeGreaterThan(0);

      await recreateDst();
      const restored = restore(["--yes", "--identity", identity, dbBackup]);
      expect(restored.status, restored.stderr).toBe(0);
      expect(await rowCounts(clientFor(dstUrl))).toEqual(await rowCounts(clientFor(srcUrl)));
    });
  });
});
