import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "./helpers";

// ADR 0026의 마이그레이션(20261228090000_material_category) 시험. 새 DB에 모든 마이그레이션을 적용한 뒤 category 열을 걷어 이전 모양으로 만들고
// 기존 글을 넣은 다음, 이 마이그레이션의 SQL을 그대로 다시 실행해 이관 결과를 본다.
const root = join(import.meta.dirname, "..", "..");
const MIGRATION = join(root, "prisma", "migrations", "20261228090000_material_category", "migration.sql");
const dbName = `mig_category_${Math.random().toString(36).slice(2, 8)}`;

let admin: PrismaClient;
let db: PrismaClient;

/** `--` 주석을 걷고 `;`로 끝나는 문장 단위로 자른다(이 마이그레이션에는 문자열 안의 `;`가 없다). */
const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");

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

const categoryColumn = () =>
  db.$queryRaw<{ is_nullable: string; column_default: string | null; udt_name: string }[]>`
    SELECT is_nullable, column_default, udt_name FROM information_schema.columns WHERE table_name = 'materials' AND column_name = 'category'`;
const NOT_NULL_NO_DEFAULT = [{ is_nullable: "NO", column_default: null, udt_name: "material_category" }];

describe("자료 분류 마이그레이션 (ADR 0026)", () => {
  it("새 DB: materials.category는 NOT NULL이고 기본값이 없다", async () => {
    expect(await categoryColumn()).toEqual(NOT_NULL_NO_DEFAULT);
  });

  it("기존 글: 영상 첨부(video_link·video)가 있으면 영상자료, 없으면 문서자료가 되고 NOT NULL이 걸린다", async () => {
    await db.$executeRawUnsafe(`ALTER TABLE materials DROP COLUMN category`);
    await db.$executeRawUnsafe(`DROP TYPE material_category`);

    const teacherId = crypto.randomUUID();
    await db.$executeRaw`INSERT INTO teachers (id, email, password_hash) VALUES (${teacherId}::uuid, 'mig@example.test', 'x')`;
    const year = await db.schoolYear.create({ data: { year: 2027, startsOn: new Date("2027-03-01"), endsOn: new Date("2028-02-29") } });
    const course = await db.course.create({ data: { schoolYearId: year.id, teacherId, subject: "수학", grade: 1, classNo: 1 } });

    const seed = async (title: string, kinds: string[]) => {
      const id = crypto.randomUUID();
      await db.$executeRaw`INSERT INTO materials (id, course_id, title) VALUES (${id}::uuid, ${course.id}::uuid, ${title})`;
      for (const kind of kinds) {
        if (kind === "video") {
          const blob = await db.fileBlob.create({ data: { storageKey: `mig/${id}`, originalName: "v.mp4", mime: "video/mp4", size: 1, sha256: "a".repeat(64), createdByTeacherId: teacherId } });
          await db.$executeRaw`INSERT INTO material_files (material_id, kind, title, blob_id) VALUES (${id}::uuid, 'video', 't', ${blob.id}::uuid)`;
          continue;
        }
        const url = kind === "video_link" ? "https://www.youtube.com/watch?v=dQw4w9WgXcQ" : "https://docs.google.com/document/d/abc";
        await db.$executeRawUnsafe(`INSERT INTO material_files (material_id, kind, title, external_url) VALUES ('${id}', '${kind}', 't', '${url}')`);
      }
      return id;
    };
    const videoOnly = await seed("영상 링크", ["video_link"]);
    const videoFile = await seed("영상 파일", ["video"]);
    const mixed = await seed("영상과 문서", ["gdoc_link", "video_link"]);
    const document = await seed("문서", ["gdoc_link"]);
    const empty = await seed("첨부 없음", []);
    const before = await db.$queryRaw<{ id: string; updated_at: Date }[]>`SELECT id, updated_at FROM materials ORDER BY id`;

    for (const statement of statements(readFileSync(MIGRATION, "utf8"))) await db.$executeRawUnsafe(statement);

    const rows = await db.material.findMany({ select: { id: true, category: true } });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.category]))).toEqual({ [videoOnly]: "video", [videoFile]: "video", [mixed]: "video", [document]: "document", [empty]: "document" });
    expect(await categoryColumn()).toEqual(NOT_NULL_NO_DEFAULT);
    // 이관은 글의 수정 시각을 바꾸지 않는다(학생 목록에 보이는 날짜).
    expect(await db.$queryRaw`SELECT id, updated_at FROM materials ORDER BY id`).toEqual(before);
  });
});
