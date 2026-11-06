import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { hashCode, isWellFormedCode } from "@/modules/auth/code";
import { listPublishedMaterials } from "@/modules/materials/service";
import { getStudentAnswer, listStudentProblems } from "@/modules/problems/problems";
import { listStudentUnits } from "@/modules/problems/units";
import { SEED_NODE_ARGS } from "../support/seed-command";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { createTestDb } from "./helpers";
import { resetDb } from "./support/reset";

const root = join(import.meta.dirname, "..", "..");
const TEST_PEPPER = "test-only-pepper-0000000000000000";
const TEST_PASSWORD = "test-only-teacher-password";

type SeedCodes = {
  year: number;
  courses: { teacher: string; subject: string; grade: number; classNo: number; named: boolean; students: { number: number; name: string | null; code: string }[] }[];
};

let db: PrismaClient;
let workDir: string;
let filesDir: string;

function runSeed(env: Record<string, string>, codesFile: string) {
  return spawnSync(process.execPath, SEED_NODE_ARGS, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      CODE_PEPPER: TEST_PEPPER,
      SESSION_SECRET: TEST_SESSION_SECRET,
      FILES_DIR: filesDir,
      SEED_TEACHER_PASSWORD: TEST_PASSWORD,
      SEED_CODES_PATH: codesFile,
      ...env,
    },
  });
}

async function counts() {
  const [teachers, years, courses, students, materials, materialFiles, units, problems, blobs] = await Promise.all([
    db.teacher.count(),
    db.schoolYear.count(),
    db.course.count(),
    db.student.count(),
    db.material.count(),
    db.materialFile.count(),
    db.unit.count(),
    db.problem.count(),
    db.fileBlob.count(),
  ]);
  return { teachers, years, courses, students, materials, materialFiles, units, problems, blobs };
}

/** 저장 볼륨에 놓인 파일(.tmp 제외)의 상대 경로 */
function storedFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? (name === ".tmp" ? [] : walk(path)) : [path.slice(filesDir.length + 1).replaceAll("\\", "/")];
    });
  return walk(filesDir).sort();
}

const COURSE_OF = { owner: { email: "teacher@example.test", classNo: 1 }, other: { email: "teacher2@example.test", classNo: 1 } } as const;
const courseOf = (who: keyof typeof COURSE_OF) =>
  db.course.findFirstOrThrow({ where: { teacher: { email: COURSE_OF[who].email }, classNo: COURSE_OF[who].classNo, schoolYear: { year: 2027 } } });

beforeAll(async () => {
  db = createTestDb();
  await resetDb(db); // 시드는 빈 DB를 전제로 개수를 센다
  workDir = mkdtempSync(join(tmpdir(), "classroom-seed-"));
  filesDir = join(workDir, "files");
  mkdirSync(filesDir);
});
afterAll(async () => {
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

  it("교사 2명(owner teacher@example.test, teacher teacher2@example.test)이 Argon2id 해시로 만들어지고 비밀번호 교체 없이 바로 로그인할 수 있다(ADR 0021)", async () => {
    const teachers = await db.teacher.findMany({ orderBy: { email: "asc" } });
    expect(teachers.map((t) => [t.email, t.role])).toEqual([
      ["teacher2@example.test", "teacher"],
      ["teacher@example.test", "owner"],
    ]);
    for (const teacher of teachers) {
      expect(teacher.passwordHash).toMatch(/^\$argon2id\$/);
      expect(teacher.passwordHash).not.toContain(TEST_PASSWORD);
      expect(teacher).toMatchObject({ mustChangePassword: false, tempPasswordExpiresAt: null, disabledAt: null });
    }
  });

  it("가상 학년도 2027과 강좌 4개(교사1 3개, 교사2 1개)가 만들어지고, 두 교사가 같은 키(수학 1학년 1반)의 강좌를 각자 가진다", async () => {
    const year = await db.schoolYear.findUniqueOrThrow({ where: { year: 2027 } });
    expect(year.readOnly).toBe(false);
    const courses = await db.course.findMany({
      where: { schoolYearId: year.id },
      include: { _count: { select: { students: true } }, teacher: { select: { email: true } } },
      orderBy: [{ teacher: { email: "asc" } }, { classNo: "asc" }],
    });
    expect(courses.map((c) => [c.teacher.email, c.classNo])).toEqual([
      ["teacher2@example.test", 1],
      ["teacher@example.test", 1],
      ["teacher@example.test", 2],
      ["teacher@example.test", 3],
    ]);
    expect(courses.map((c) => c._count.students)).toEqual([25, 25, 25, 25]);
  });

  it("이름 있는 명단 3개는 '학생01'… 형식, 이름 없는 강좌 1개는 name이 전부 null이다", async () => {
    const courses = await db.course.findMany({ orderBy: [{ classNo: "asc" }, { teacherId: "asc" }], include: { students: { orderBy: { number: "asc" } } } });
    const named = courses.filter((c) => c.students.every((s) => s.name !== null));
    const slots = courses.filter((c) => c.students.every((s) => s.name === null));
    expect(named).toHaveLength(3);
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
      expect(codes.courses).toHaveLength(4);
      expect(codes.courses.map((c) => c.teacher)).toEqual(["teacher@example.test", "teacher@example.test", "teacher@example.test", "teacher2@example.test"]);
      const all = codes.courses.flatMap((c) => c.students.map((s) => s.code));
      expect(all).toHaveLength(100);
      expect(new Set(all).size).toBe(100);
      expect(all.every(isWellFormedCode)).toBe(true);

      const stored = new Set((await db.student.findMany({ select: { codeHash: true } })).map((s) => s.codeHash));
      for (const code of all.slice(0, 5)) expect(stored).toContain(await hashCode(code));
      expect(stored.size).toBe(100);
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

  it("교사 1의 1반 자료 7개(고정 1·비공개 1)에 pdf·docx·xlsx·hwp+pdf·유튜브·Vimeo·구글 문서·시트·슬라이드가 모두 붙는다", async () => {
    const course = await courseOf("owner");
    const materials = await db.material.findMany({ where: { courseId: course.id }, include: { files: { include: { blob: true }, orderBy: { sort: "asc" } } } });
    expect(materials).toHaveLength(7);
    expect(materials.filter((m) => m.pinned)).toHaveLength(1);
    expect(materials.filter((m) => !m.published).map((m) => m.files.length)).toEqual([0]); // 작성 중인 글

    const files = materials.flatMap((m) => m.files);
    expect(new Set(files.map((f) => f.kind))).toEqual(new Set(["pdf", "docx", "xlsx", "hwp", "video_link", "gdoc_link"]));
    const urls = files.flatMap((f) => (f.externalUrl ? [f.externalUrl] : []));
    for (const part of ["youtube.com/watch", "vimeo.com/", "docs.google.com/document/", "docs.google.com/spreadsheets/", "docs.google.com/presentation/"]) {
      expect(urls.filter((url) => url.includes(part)), part).toHaveLength(1);
    }
    // 구글 문서 공개 검사는 시험 preload가 200으로 막아 둔 fetch를 탄다(실제 네트워크 요청 없음): 스텁이 걸렸다면 셋 다 true다
    const gdocs = files.filter((f) => f.kind === "gdoc_link");
    expect(gdocs).toHaveLength(3);
    expect(gdocs.map((f) => f.linkPublic)).toEqual([true, true, true]);
    // hwp는 같은 내용의 pdf를 짝으로 한 글에 둔다
    const hwpMaterial = materials.find((m) => m.files.some((f) => f.kind === "hwp"))!;
    expect(hwpMaterial.files.map((f) => f.kind).sort()).toEqual(["hwp", "pdf"]);
    // docx·xlsx는 worker 없이도 미리볼 수 있게 변환본이 붙어 있다
    for (const file of files.filter((f) => f.kind === "docx" || f.kind === "xlsx")) {
      expect(file.blob).toMatchObject({ status: "ready" });
      expect(file.blob!.previewKey).not.toBeNull();
    }
  });

  it("교사 1의 1반 소단원 3개는 4~5문항(하·중·상, 수식)이고 해설 공개 설정이 서로 다르며 그림이 문항에 연결된다", async () => {
    const course = await courseOf("owner");
    const units = await db.unit.findMany({ where: { courseId: course.id }, include: { problems: true }, orderBy: { sort: "asc" } });
    expect(units).toHaveLength(3);
    for (const unit of units) {
      expect(unit.problems.length).toBeGreaterThanOrEqual(4);
      expect(unit.problems.length).toBeLessThanOrEqual(5);
      expect(new Set(unit.problems.map((p) => p.difficulty))).toEqual(new Set(["low", "mid", "high"]));
      for (const problem of unit.problems) {
        expect(problem.bodyHtml).toContain('class="katex"');
        for (const md of [problem.bodyMd, problem.solutionMd]) {
          expect(md).not.toContain("<<그림>>"); // 그림 자리표시자가 남지 않는다
          expect(md).not.toContain("\\n"); // 글자 그대로의 역슬래시-n이 아니라 진짜 줄바꿈이다
        }
        expect(problem.bodyMd.includes("blob:")).toBe(problem.bodyHtml.includes("<img"));
      }
    }
    expect(new Set(units.map((u) => [u.solutionVisibleLow, u.solutionVisibleMid, u.solutionVisibleHigh].join())).size).toBe(3);
    expect(units.flatMap((u) => u.problems).filter((p) => !p.published)).toHaveLength(1); // 작성 중인 문항

    const images = await db.problemImage.findMany({ where: { problem: { unit: { courseId: course.id } } }, include: { blob: true } });
    expect(images.length).toBeGreaterThanOrEqual(3); // 본문 2개 + 해설 1개
    expect(new Set(images.map((i) => i.field))).toEqual(new Set(["body", "solution"]));
    expect(images.every((i) => i.blob.mime === "image/png")).toBe(true);
  });

  it("교사 2의 1반에는 라이브러리 복사 시연용 소단원 1개(문항 3개, 그림 1개)와 자료 1개가 있다", async () => {
    const course = await courseOf("other");
    const units = await db.unit.findMany({ where: { courseId: course.id }, include: { problems: true } });
    expect(units.map((u) => u.problems.length)).toEqual([3]);
    expect(await db.problemImage.count({ where: { problem: { unit: { courseId: course.id } } } })).toBe(1);
    const materials = await db.material.findMany({ where: { courseId: course.id }, include: { files: true } });
    expect(materials).toHaveLength(1);
    expect(materials[0].files.map((f) => f.kind).sort()).toEqual(["pdf", "video_link"]);
  });

  it("수업 내용은 교사 1·교사 2의 1반에만 있고, 첨부·그림 파일은 그 강좌의 교사가 올린 것이다", async () => {
    const empty = await db.course.findMany({ where: { teacher: { email: "teacher@example.test" }, classNo: { not: 1 } }, select: { id: true } });
    expect(empty).toHaveLength(2);
    const ids = empty.map((c) => c.id);
    expect(await db.material.count({ where: { courseId: { in: ids } } })).toBe(0);
    expect(await db.unit.count({ where: { courseId: { in: ids } } })).toBe(0);

    const attached = await db.materialFile.findMany({ where: { blobId: { not: null } }, include: { blob: true, material: { include: { course: true } } } });
    const drawn = await db.problemImage.findMany({ include: { blob: true, problem: { include: { unit: { include: { course: true } } } } } });
    const pairs = [
      ...attached.map((f) => ({ uploader: f.blob!.createdByTeacherId, teacher: f.material.course.teacherId })),
      ...drawn.map((i) => ({ uploader: i.blob.createdByTeacherId, teacher: i.problem.unit.course.teacherId })),
    ];
    expect(pairs.length).toBeGreaterThan(0);
    for (const { uploader, teacher } of pairs) expect(uploader).toBe(teacher);
  });

  it("blob 행의 원본·변환본 파일이 저장 볼륨에 모두 있고, 그 밖의 파일은 없다", async () => {
    const blobs = await db.fileBlob.findMany();
    const keys = blobs.flatMap((b) => [b.storageKey, ...(b.previewKey ? [b.previewKey] : [])]);
    expect(keys.length).toBe(12); // 원본 10(교사 1: 8, 교사 2: 2) + 변환본 2
    expect(storedFiles()).toEqual([...keys].sort());
  });

  it("학생 화면의 서비스가 시드 내용을 채워 준다(공개 자료 6개, 소단원 3개, 공개 문항, 해설 공개 설정별 응답)", async () => {
    const course = await courseOf("owner");
    expect(await listPublishedMaterials(course.id)).toHaveLength(6);
    const units = await listStudentUnits(course.id);
    expect(units.map((u) => u.title)).toEqual(["다항식의 덧셈과 곱셈", "이차방정식과 이차함수", "두 점 사이의 거리"]);
    expect((await listStudentProblems(course.id, units[1].id)).length).toBe(4); // 비공개 1개 제외

    const answerOf = async (unitIndex: number) => {
      const [problem] = await listStudentProblems(course.id, units[unitIndex].id, "high");
      return getStudentAnswer(course.id, problem.id);
    };
    expect((await answerOf(0)).solutionHtml).toBeDefined(); // 해설 모두 공개
    expect((await answerOf(1)).solutionHtml).toBeUndefined(); // 상만 비공개
    expect((await answerOf(2)).solutionHtml).toBeUndefined(); // 모두 비공개
  });

  it("다시 실행하면 중복 없이 같은 행 수로 다시 만들어지고, 이전 파일은 지워지며 코드는 새로 발급된다", async () => {
    const before = await counts();
    expect(before).toEqual({ teachers: 2, years: 1, courses: 4, students: 100, materials: 8, materialFiles: 13, units: 4, problems: 18, blobs: 10 });
    const filesBefore = storedFiles();
    const secondFile = join(workDir, "second.json");
    const result = runSeed({ NODE_ENV: "development" }, secondFile);
    expect(result.status).toBe(0);
    expect(await counts()).toEqual(before);
    const filesAfter = storedFiles();
    expect(filesAfter).toHaveLength(filesBefore.length);
    expect(filesAfter.filter((key) => filesBefore.includes(key))).toEqual([]); // 이전 시드의 파일이 남지 않는다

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
    expect(result.stdout).toMatch(/teacher2@example\.test/);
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

  it("시드 교사 둘은 허용하고, 세 번째 교사(시드 목록 밖)가 있으면 거부한다 (이름이 비슷해도 SEED_EMAILS 정확 일치만 인정)", async () => {
    const lookalike = await db.teacher.create({ data: { email: "teacher3@example.test", passwordHash: "x" } });
    try {
      const before = await counts();
      const result = runSeed({ NODE_ENV: "development" }, join(workDir, "lookalike.json"));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/다른 교사/);
      expect(await counts()).toEqual(before);
    } finally {
      await db.teacher.delete({ where: { id: lookalike.id } });
    }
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

  it.each([
    ["FILES_DIR", { FILES_DIR: "" }],
    ["SESSION_SECRET", { SESSION_SECRET: "too-short" }],
  ])("%s가 없거나 모자라면 아무것도 쓰지 않고 거부한다", async (name, env) => {
    const before = await counts();
    const file = join(workDir, "missing-env.json");
    const result = runSeed({ NODE_ENV: "development", ...env }, file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
    expect(existsSync(file)).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it.each([
    ["SEED_YOUTUBE_URL", "https://example.test/watch?v=jNQXAC9IVRw"], // 지원하지 않는 주소
    ["SEED_GDOC_SHEET_URL", "https://docs.google.com/document/d/195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE/edit"], // 시트 자리에 문서 주소
  ])("%s가 잘못된 주소면 DB를 건드리기 전에 변수 이름을 알리고 멈춘다", async (name, value) => {
    const before = await counts();
    const filesBefore = storedFiles();
    const file = join(workDir, "bad-link.json");
    const result = runSeed({ NODE_ENV: "development", [name]: value }, file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
    expect(existsSync(file)).toBe(false);
    expect(await counts()).toEqual(before);
    expect(storedFiles()).toEqual(filesBefore);
  });

  it("링크 환경변수로 영상·문서 주소를 바꿀 수 있다", async () => {
    const result = runSeed(
      { NODE_ENV: "development", SEED_YOUTUBE_URL: "https://youtu.be/AbCdEfGhIjK", SEED_VIMEO_URL: "https://vimeo.com/123456789" },
      join(workDir, "links.json"),
    );
    expect(result.status).toBe(0);
    const urls = (await db.materialFile.findMany({ where: { externalUrl: { not: null } }, select: { externalUrl: true } })).map((f) => f.externalUrl);
    expect(urls).toContain("https://www.youtube.com/watch?v=AbCdEfGhIjK");
    expect(urls).toContain("https://vimeo.com/123456789");
    expect(urls).not.toContain("https://vimeo.com/76979871"); // 기본값이 아니라 지정한 주소
  });

  it("CODE_PEPPER가 없으면 실패한다", () => {
    const result = runSeed({ NODE_ENV: "development", CODE_PEPPER: "" }, join(workDir, "nopepper.json"));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/CODE_PEPPER/);
  });
});
