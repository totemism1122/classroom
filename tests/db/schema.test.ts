import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "./helpers";

const root = join(import.meta.dirname, "..", "..");
const prismaCli = join(root, "node_modules", "prisma", "build", "index.js");

const STAGE1_TABLES = [
  "audit_log",
  "courses",
  "login_attempts",
  "notifications",
  "remember_tokens",
  "school_years",
  "sessions",
  "students",
  "teachers",
];

// ARCHITECTURE 7절 "개인정보 컬럼 최소": 번호·이름 외 개인정보 열을 두지 않는다. 열이 늘면 이 목록을 보고 판단하게 한다.
const STUDENT_COLUMNS = ["code_hash", "code_issued_at", "course_id", "id", "name", "number", "status"];

let db: PrismaClient;

beforeAll(() => {
  db = createTestDb();
});
afterAll(async () => {
  await db.$disconnect();
});

async function columnsOf(table: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ column_name: string }[]>`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table} ORDER BY column_name`;
  return rows.map((r) => r.column_name);
}

describe("마이그레이션 결과", () => {
  it("1단계 테이블 9개가 모두 있다", async () => {
    const rows = await db.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations' ORDER BY table_name`;
    expect(rows.map((r) => r.table_name)).toEqual(STAGE1_TABLES);
  });

  it("모든 시각 열은 timestamptz, 날짜 열은 date다", async () => {
    const rows = await db.$queryRaw<{ column_name: string; data_type: string }[]>`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'`;
    const timeLike = rows.filter((r) => /_at$/.test(r.column_name) || /_on$/.test(r.column_name) || r.data_type.startsWith("timestamp"));
    expect(timeLike.length).toBeGreaterThan(0);
    const bad = timeLike.filter((r) =>
      r.column_name.endsWith("_on") ? r.data_type !== "date" : r.data_type !== "timestamp with time zone",
    );
    expect(bad).toEqual([]);
  });

  it("students 열은 허용 목록과 정확히 같다 (번호·이름 외 개인정보 열 없음)", async () => {
    expect(await columnsOf("students")).toEqual(STUDENT_COLUMNS);
  });

  it("schema.prisma와 migrations 사이에 drift가 없다", () => {
    // 종료 코드 0 = 차이 없음, 2 = 차이 있음(execFileSync가 throw)
    expect(() =>
      execFileSync(
        process.execPath,
        [prismaCli, "migrate", "diff", "--from-config-datasource", "--to-schema", "prisma/schema.prisma", "--exit-code"],
        { cwd: root, env: { ...process.env }, stdio: "pipe" },
      ),
    ).not.toThrow();
  });
});

describe("제약", () => {
  const ids: { teacherId?: string; yearId?: string; courseId?: string } = {};

  beforeAll(async () => {
    const teacher = await db.teacher.create({ data: { email: "schema-test@example.test", passwordHash: "x" } });
    const year = await db.schoolYear.create({
      data: { year: 2098, startsOn: new Date("2098-03-02"), endsOn: new Date("2099-02-28") },
    });
    const course = await db.course.create({
      data: { schoolYearId: year.id, teacherId: teacher.id, subject: "수학", grade: 1, classNo: 1 },
    });
    Object.assign(ids, { teacherId: teacher.id, yearId: year.id, courseId: course.id });
  });

  afterEach(async () => {
    await db.session.deleteMany({});
    await db.student.deleteMany({ where: { courseId: ids.courseId } });
  });

  afterAll(async () => {
    await db.course.deleteMany({ where: { id: ids.courseId } });
    await db.schoolYear.deleteMany({ where: { id: ids.yearId } });
    await db.teacher.deleteMany({ where: { id: ids.teacherId } });
  });

  const student = (number: number, codeHash: string) => ({
    courseId: ids.courseId!,
    number,
    codeHash,
    codeIssuedAt: new Date(),
  });

  it("unique(course_id, number) 위반은 거부된다", async () => {
    await db.student.create({ data: student(1, "hash-a") });
    await expect(db.student.create({ data: student(1, "hash-b") })).rejects.toMatchObject({ code: "P2002" });
  });

  it("code_hash unique 위반은 거부된다", async () => {
    await db.student.create({ data: student(1, "hash-same") });
    await expect(db.student.create({ data: student(2, "hash-same") })).rejects.toMatchObject({ code: "P2002" });
  });

  it("name은 비워 둘 수 있다 (ADR 0007 슬롯 선발급)", async () => {
    const row = await db.student.create({ data: student(1, "hash-slot") });
    expect(row.name).toBeNull();
    expect(row.status).toBe("active");
  });

  const sessionBase = () => ({ tokenHash: `token-${Math.random()}`, expiresAt: new Date(Date.now() + 3_600_000) });

  it("sessions CHECK: student_id·teacher_id가 둘 다 null이면 실패", async () => {
    await expect(db.session.create({ data: sessionBase() })).rejects.toThrow(/sessions_owner_exactly_one/);
  });

  it("sessions CHECK: 둘 다 값이 있으면 실패", async () => {
    const s = await db.student.create({ data: student(1, "hash-both") });
    await expect(
      db.session.create({ data: { ...sessionBase(), studentId: s.id, teacherId: ids.teacherId! } }),
    ).rejects.toThrow(/sessions_owner_exactly_one/);
  });

  it("sessions CHECK: 학생만 또는 교사만 있으면 성공", async () => {
    const s = await db.student.create({ data: student(1, "hash-one") });
    await expect(db.session.create({ data: { ...sessionBase(), studentId: s.id } })).resolves.toBeTruthy();
    await expect(db.session.create({ data: { ...sessionBase(), teacherId: ids.teacherId! } })).resolves.toBeTruthy();
  });
});
