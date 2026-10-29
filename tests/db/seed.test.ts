import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { hashCode, isWellFormedCode } from "@/modules/auth/code";
import { createTestDb } from "./helpers";

const root = join(import.meta.dirname, "..", "..");
const TEST_PEPPER = "test-only-pepper-0000000000000000";
const TEST_PASSWORD = "test-only-teacher-password";

type SeedCodes = {
  year: number;
  courses: { subject: string; grade: number; classNo: number; named: boolean; students: { number: number; name: string | null; code: string }[] }[];
};

let db: PrismaClient;
let workDir: string;

function runSeed(env: Record<string, string>, codesFile: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/seed.ts"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      CODE_PEPPER: TEST_PEPPER,
      SEED_TEACHER_PASSWORD: TEST_PASSWORD,
      SEED_CODES_PATH: codesFile,
      ...env,
    },
  });
}

async function counts() {
  const [teachers, years, courses, students] = await Promise.all([
    db.teacher.count(),
    db.schoolYear.count(),
    db.course.count(),
    db.student.count(),
  ]);
  return { teachers, years, courses, students };
}

beforeAll(() => {
  db = createTestDb();
  workDir = mkdtempSync(join(tmpdir(), "classroom-seed-"));
});
afterAll(async () => {
  // 시드 데이터를 남기지 않는다: 시드 owner가 남으면 owner 0명을 전제로 하는 다른 db 테스트가 실행 순서에 따라 깨진다.
  const seeded = await db.teacher.findMany({ where: { email: "teacher@example.test" }, select: { id: true } });
  const courseIds = (await db.course.findMany({ where: { teacherId: { in: seeded.map((t) => t.id) } }, select: { id: true } })).map((c) => c.id);
  await db.student.deleteMany({ where: { courseId: { in: courseIds } } });
  await db.course.deleteMany({ where: { id: { in: courseIds } } });
  await db.schoolYear.deleteMany({ where: { year: 2027, courses: { none: {} } } });
  await db.teacher.deleteMany({ where: { id: { in: seeded.map((t) => t.id) } } });
  await db.$disconnect();
  rmSync(workDir, { recursive: true, force: true });
});

describe("시드", () => {
  const firstCodes = () => join(workDir, "first.json");
  let firstStdout = "";

  beforeAll(() => {
    const result = runSeed({ NODE_ENV: "development" }, firstCodes());
    expect(result.stderr).not.toMatch(/error/i); // 경고 출력은 허용하되 오류는 없어야 한다
    expect(result.status).toBe(0);
    firstStdout = result.stdout;
  });

  it("교사 1명(teacher@example.test)이 Argon2id 해시로 만들어지고 TOTP는 비어 있다", async () => {
    const teachers = await db.teacher.findMany();
    expect(teachers).toHaveLength(1);
    expect(teachers[0].email).toBe("teacher@example.test");
    expect(teachers[0].passwordHash).toMatch(/^\$argon2id\$/);
    expect(teachers[0].passwordHash).not.toContain(TEST_PASSWORD);
    expect(teachers[0].totpSecretEnc).toBeNull();
    expect(teachers[0].totpEnabledAt).toBeNull();
  });

  it("가상 학년도 2027과 강좌 3개가 만들어진다", async () => {
    const year = await db.schoolYear.findUniqueOrThrow({ where: { year: 2027 } });
    expect(year.readOnly).toBe(false);
    const courses = await db.course.findMany({ where: { schoolYearId: year.id }, include: { _count: { select: { students: true } } } });
    expect(courses).toHaveLength(3);
    expect(courses.map((c) => c._count.students)).toEqual([25, 25, 25]);
  });

  it("이름 있는 명단 2개는 '학생01'… 형식, 이름 없는 강좌 1개는 name이 전부 null이다", async () => {
    const courses = await db.course.findMany({ orderBy: { classNo: "asc" }, include: { students: { orderBy: { number: "asc" } } } });
    const named = courses.filter((c) => c.students.every((s) => s.name !== null));
    const slots = courses.filter((c) => c.students.every((s) => s.name === null));
    expect(named).toHaveLength(2);
    expect(slots).toHaveLength(1);
    for (const course of named) {
      expect(course.students.map((s) => s.number)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
      expect(course.students.map((s) => s.name)).toEqual(
        Array.from({ length: 25 }, (_, i) => `학생${String(i + 1).padStart(2, "0")}`),
      );
    }
    expect(slots[0].students.map((s) => s.number)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it(".seed-codes.json의 코드는 형식이 맞고, 해시하면 DB의 code_hash와 같다", async () => {
    vi.stubEnv("CODE_PEPPER", TEST_PEPPER);
    try {
      const codes = JSON.parse(readFileSync(firstCodes(), "utf8")) as SeedCodes;
      expect(codes.year).toBe(2027);
      expect(codes.courses).toHaveLength(3);
      const all = codes.courses.flatMap((c) => c.students.map((s) => s.code));
      expect(all).toHaveLength(75);
      expect(new Set(all).size).toBe(75);
      expect(all.every(isWellFormedCode)).toBe(true);

      const stored = new Set((await db.student.findMany({ select: { codeHash: true } })).map((s) => s.codeHash));
      for (const code of all.slice(0, 5)) expect(stored).toContain(await hashCode(code));
      expect(stored.size).toBe(75);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("평문 코드는 stdout 표에 나오고 DB의 어느 학생 열에도 없다", async () => {
    const codes = JSON.parse(readFileSync(firstCodes(), "utf8")) as SeedCodes;
    const sample = codes.courses[0].students[0].code;
    expect(firstStdout).toContain(sample);
    const rows = await db.student.findMany();
    expect(JSON.stringify(rows)).not.toContain(sample);
  });

  it("다시 실행해도 행 수가 같고 코드는 새로 발급된다", async () => {
    const before = await counts();
    const secondFile = join(workDir, "second.json");
    const result = runSeed({ NODE_ENV: "development" }, secondFile);
    expect(result.status).toBe(0);
    expect(await counts()).toEqual(before);
    expect(before).toEqual({ teachers: 1, years: 1, courses: 3, students: 75 });

    const a = JSON.parse(readFileSync(firstCodes(), "utf8")) as SeedCodes;
    const b = JSON.parse(readFileSync(secondFile, "utf8")) as SeedCodes;
    expect(b.courses.flatMap((c) => c.students.map((s) => s.code))).not.toEqual(
      a.courses.flatMap((c) => c.students.map((s) => s.code)),
    );
  });

  it("SEED_TEACHER_PASSWORD가 없으면 비밀번호를 생성해 stdout에 한 번 출력한다", () => {
    const result = runSeed({ NODE_ENV: "development", SEED_TEACHER_PASSWORD: "" }, join(workDir, "third.json"));
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/teacher@example\.test/);
    expect(result.stdout).toMatch(/비밀번호/);
  });

  it("NODE_ENV=production이면 실행을 거부하고 아무것도 쓰지 않는다", async () => {
    const before = await counts();
    const file = join(workDir, "prod.json");
    const result = runSeed({ NODE_ENV: "production" }, file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/production/);
    expect(existsSync(file)).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it("시드 교사가 아닌 교사의 2027 강좌가 있으면 거부하고 아무것도 지우지 않는다", async () => {
    const year = await db.schoolYear.findUniqueOrThrow({ where: { year: 2027 } });
    const other = await db.teacher.create({ data: { email: "other@example.test", passwordHash: "x" } });
    const course = await db.course.create({
      data: { schoolYearId: year.id, teacherId: other.id, subject: "국어", grade: 1, classNo: 1 },
    });
    try {
      const before = await counts();
      const file = join(workDir, "other-course.json");
      const result = runSeed({ NODE_ENV: "development" }, file);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/다른 교사/);
      expect(existsSync(file)).toBe(false);
      expect(await counts()).toEqual(before);
      expect(await db.course.findUnique({ where: { id: course.id } })).not.toBeNull();
    } finally {
      await db.course.delete({ where: { id: course.id } });
      await db.teacher.delete({ where: { id: other.id } });
    }
  });

  it("강좌가 없어도 시드 교사가 아닌 교사가 DB에 있으면 거부한다", async () => {
    const other = await db.teacher.create({ data: { email: "other2@example.test", passwordHash: "x" } });
    try {
      const before = await counts();
      const result = runSeed({ NODE_ENV: "development" }, join(workDir, "other-teacher.json"));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/다른 교사/);
      expect(await counts()).toEqual(before);
    } finally {
      await db.teacher.delete({ where: { id: other.id } });
    }
  });

  it("DATABASE_URL 호스트가 로컬이 아니면 SEED_ALLOW_REMOTE=1 없이는 거부한다 (연결 시도 전에)", () => {
    const file = join(workDir, "remote.json");
    const result = runSeed({ NODE_ENV: "development", DATABASE_URL: "postgresql://u:p@db.example.test:5432/classroom" }, file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/SEED_ALLOW_REMOTE/);
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ["?host=", "postgresql://u:p@localhost:5432/classroom?host=prod.example.test"],
    ["?hostaddr=", "postgresql://u:p@localhost:5432/classroom?hostaddr=203.0.113.7"],
    ["?host= 대문자", "postgresql://u:p@127.0.0.1:5432/classroom?sslmode=disable&HOST=prod.example.test"],
  ])("로컬 호스트처럼 보여도 쿼리에 %s가 있으면 SEED_ALLOW_REMOTE=1 없이는 거부한다", (_label, url) => {
    const file = join(workDir, "query-host.json");
    const result = runSeed({ NODE_ENV: "development", DATABASE_URL: url }, file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/SEED_ALLOW_REMOTE/);
    expect(existsSync(file)).toBe(false);
  });

  it("CODE_PEPPER가 없으면 실패한다", () => {
    const result = runSeed({ NODE_ENV: "development", CODE_PEPPER: "" }, join(workDir, "nopepper.json"));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/CODE_PEPPER/);
  });
});
