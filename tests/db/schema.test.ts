import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "./helpers";
import { resetDb } from "./support/reset";

const root = join(import.meta.dirname, "..", "..");
const prismaCli = join(root, "node_modules", "prisma", "build", "index.js");

// 1단계(9개) + 2단계(ADR 0018, 7개). 단계가 늘면 이 목록에 더한다.
const APP_TABLES = [
  "audit_log",
  "file_blobs",
  "courses",
  "login_attempts",
  "material_files",
  "materials",
  "notifications",
  "problem_images",
  "problem_views",
  "problems",
  "remember_tokens",
  "school_years",
  "sessions",
  "students",
  "units",
  "teachers",
];

// ARCHITECTURE 7절 "개인정보 컬럼 최소": 번호·이름 외 개인정보 열을 두지 않는다. 열이 늘면 이 목록을 보고 판단하게 한다.
const STUDENT_COLUMNS = ["code_hash", "code_issued_at", "course_id", "id", "name", "number", "status"];

let db: PrismaClient;

beforeAll(async () => {
  db = createTestDb();
  await resetDb(db);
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
  it("1·2단계 테이블 16개가 모두 있다", async () => {
    const rows = await db.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations' ORDER BY table_name`;
    expect(rows.map((r) => r.table_name).sort()).toEqual([...APP_TABLES].sort());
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

  it("teacher_role은 owner·teacher 두 값이고 기본값은 teacher다 (ADR 0014)", async () => {
    const roles = await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'teacher_role' ORDER BY e.enumsortorder`;
    expect(roles.map((r) => r.enumlabel)).toEqual(["owner", "teacher"]);
    const [column] = await db.$queryRaw<{ column_default: string }[]>`
      SELECT column_default FROM information_schema.columns WHERE table_name = 'teachers' AND column_name = 'role'`;
    expect(column.column_default).toContain("'teacher'");
  });

  it("teachers에 교사 계정 열이 있다 (ADR 0014)", async () => {
    expect(await columnsOf("teachers")).toEqual(
      [
        "disabled_at",
        "email",
        "id",
        "must_change_password",
        "password_hash",
        "role",
        "temp_password_expires_at",
        "totp_enabled_at",
        "totp_pending_secret_enc",
        "totp_secret_enc",
      ],
    );
  });

  it("시험용 DB의 인코딩은 UTF8이다 (운영과 같다)", async () => {
    const rows = await db.$queryRaw<{ enc: string }[]>`
      SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()`;
    expect(rows[0].enc).toBe("UTF8");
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

  it("students → courses는 RESTRICT: 학생이 있는 강좌 삭제는 실패하고 학생이 없으면 삭제된다", async () => {
    const course = await db.course.create({
      data: { schoolYearId: ids.yearId!, teacherId: ids.teacherId!, subject: "과학", grade: 1, classNo: 9 },
    });
    await db.student.create({ data: { courseId: course.id, number: 1, codeHash: "hash-restrict", codeIssuedAt: new Date() } });
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
    expect(await db.student.count({ where: { courseId: course.id } })).toBe(1);

    await db.student.deleteMany({ where: { courseId: course.id } });
    await expect(db.course.delete({ where: { id: course.id } })).resolves.toBeTruthy();
  });

  it("audit_log는 FK가 없다: 존재하지 않는 course_id도 uuid로 보존된다", async () => {
    const fks = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.table_constraints
      WHERE table_schema = 'public' AND table_name = 'audit_log' AND constraint_type = 'FOREIGN KEY'`;
    expect(Number(fks[0].n)).toBe(0);

    const courseId = "00000000-0000-4000-8000-000000000001";
    const row = await db.auditLog.create({ data: { actorType: "system", courseId, action: "test.no-fk" } });
    expect(row.courseId).toBe(courseId);
    await db.auditLog.delete({ where: { id: row.id } });
  });

  it("notifications에는 student_id, course_id 색인이 있다", async () => {
    const rows = await db.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'notifications'`;
    const defs = rows.map((r) => r.indexdef);
    expect(defs.some((d) => /(student_id)/.test(d))).toBe(true);
    expect(defs.some((d) => /(course_id)/.test(d))).toBe(true);
  });

  describe("CHECK 제약 (ADR 0009)", () => {
    const day = (iso: string) => new Date(iso);
    const base = () => ({ tokenHash: `token-${Math.random()}`, expiresAt: new Date(Date.now() + 3_600_000) });

    afterEach(async () => {
      await db.schoolYear.deleteMany({ where: { year: { in: [2096, 2097] } } });
      await db.loginAttempt.deleteMany({ where: { key: { startsWith: "check-" } } });
      await db.teacher.deleteMany({ where: { email: { contains: "check-" } } });
    });

    it("school_years: starts_on < ends_on (같거나 거꾸로면 실패)", async () => {
      await expect(
        db.schoolYear.create({ data: { year: 2097, startsOn: day("2097-03-02"), endsOn: day("2097-03-02") } }),
      ).rejects.toThrow(/school_years_starts_before_ends/);
      await expect(
        db.schoolYear.create({ data: { year: 2097, startsOn: day("2097-03-03"), endsOn: day("2097-03-02") } }),
      ).rejects.toThrow(/school_years_starts_before_ends/);
      await expect(
        db.schoolYear.create({ data: { year: 2096, startsOn: day("2096-03-02"), endsOn: day("2097-02-28") } }),
      ).resolves.toBeTruthy();
    });

    it("students.number > 0", async () => {
      await expect(db.student.create({ data: student(0, "hash-n0") })).rejects.toThrow(/students_number_positive/);
      await expect(db.student.create({ data: student(-1, "hash-n-1") })).rejects.toThrow(/students_number_positive/);
      await expect(db.student.create({ data: student(1, "hash-n1") })).resolves.toBeTruthy();
    });

    it("courses.grade > 0, courses.class_no > 0", async () => {
      const make = (grade: number, classNo: number) =>
        db.course.create({ data: { schoolYearId: ids.yearId!, teacherId: ids.teacherId!, subject: "체크", grade, classNo } });
      await expect(make(0, 1)).rejects.toThrow(/courses_grade_positive/);
      await expect(make(1, 0)).rejects.toThrow(/courses_class_no_positive/);
      const ok = await make(1, 1);
      await db.course.delete({ where: { id: ok.id } });
    });

    it("remember_tokens: expires_at <= hard_expires_at", async () => {
      const s = await db.student.create({ data: student(1, "hash-rt") });
      const token = (selector: string, expires: string, hard: string) => ({
        studentId: s.id,
        selector,
        validatorHash: "v",
        expiresAt: day(expires),
        hardExpiresAt: day(hard),
      });
      await expect(
        db.rememberToken.create({ data: token("sel-bad", "2030-02-02T00:00:00Z", "2030-02-01T00:00:00Z") }),
      ).rejects.toThrow(/remember_tokens_expiry_order/);
      await expect(
        db.rememberToken.create({ data: token("sel-eq", "2030-02-01T00:00:00Z", "2030-02-01T00:00:00Z") }),
      ).resolves.toBeTruthy();
    });

    it("sessions: mfa_pending이면 교사 세션이어야 한다", async () => {
      const s = await db.student.create({ data: student(1, "hash-mfa") });
      await expect(db.session.create({ data: { ...base(), studentId: s.id, mfaPending: true } })).rejects.toThrow(
        /sessions_mfa_requires_teacher/,
      );
      await expect(
        db.session.create({ data: { ...base(), teacherId: ids.teacherId!, mfaPending: true } }),
      ).resolves.toBeTruthy();
    });

    it("login_attempts.fail_count >= 0", async () => {
      const row = (key: string, failCount: number) => ({ key, failCount, windowStartedAt: new Date() });
      await expect(db.loginAttempt.create({ data: row("check-neg", -1) })).rejects.toThrow(
        /login_attempts_fail_count_nonneg/,
      );
      await expect(db.loginAttempt.create({ data: row("check-zero", 0) })).resolves.toBeTruthy();
    });

    it("teachers.email은 소문자만", async () => {
      await expect(
        db.teacher.create({ data: { email: "Check-Upper@example.test", passwordHash: "x" } }),
      ).rejects.toThrow(/teachers_email_lowercase/);
      await expect(
        db.teacher.create({ data: { email: "check-lower@example.test", passwordHash: "x" } }),
      ).resolves.toBeTruthy();
    });
  });
});
