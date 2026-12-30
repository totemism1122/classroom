import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { hashCode, isWellFormedCode } from "@/modules/auth/code";
import { limitKey } from "@/modules/auth/rate-limit";
import { listMyEntries } from "@/modules/sheets/entries";
import { parseTemplateSchema } from "@/modules/sheets/schema";
import { listTemplateEntries } from "@/modules/sheets/teacher-entries";
import { accessStatuses } from "@/modules/access";
import { listMyThreads } from "@/modules/ai/service";
import { listPublishedMaterials } from "@/modules/materials/service";
import { getStudentAnswer, listStudentProblems } from "@/modules/problems/problems";
import { listStudentUnits } from "@/modules/problems/units";
import { clearSheetSeed } from "../../scripts/seed-sheets";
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
  const [teachers, years, courses, students, materials, materialFiles, units, problems, blobs, sheetTemplates, sheetEntries, entryAttachments] = await Promise.all([
    db.teacher.count(),
    db.schoolYear.count(),
    db.course.count(),
    db.student.count(),
    db.material.count(),
    db.materialFile.count(),
    db.unit.count(),
    db.problem.count(),
    db.fileBlob.count(),
    db.sheetTemplate.count(),
    db.sheetEntry.count(),
    db.entryAttachment.count(),
  ]);
  return { teachers, years, courses, students, materials, materialFiles, units, problems, blobs, sheetTemplates, sheetEntries, entryAttachments, ...(await stage4Counts()) };
}

/** 4단계 시나리오 행 수. 감사 기록은 시드가 직접 넣는 것만 센다(서비스가 남기는 것은 불변 기록이라 쌓인다). */
async function stage4Counts() {
  const [accessWindows, accessOverrides, schoolClosures, aiSettings, aiThreads, aiMessages, notifications, seedAudit] = await Promise.all([
    db.accessWindow.count(),
    db.accessOverride.count(),
    db.schoolClosure.count(),
    db.aiSettings.count(),
    db.aiThread.count(),
    db.aiMessage.count(),
    db.notification.count(),
    db.auditLog.count({ where: { target: { startsWith: "seed:" } } }),
  ]);
  return { accessWindows, accessOverrides, schoolClosures, aiSettings, aiThreads, aiMessages, notifications, seedAudit };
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
    const photos = (await db.entryAttachment.findMany({ select: { storageKey: true } })).map((a) => a.storageKey); // 학생 사진: entry/<ab>/<uuid>
    expect(storedFiles()).toEqual([...keys, ...photos].sort()); // 첨부 행이 가리키지 않는 고아 파일이 없다
  });

  describe("시트 템플릿 3종과 가상 엔트리(관문 시나리오)", () => {
    const templates = async () => {
      const course = await courseOf("owner");
      return { course, list: await db.sheetTemplate.findMany({ where: { courseId: course.id }, orderBy: { createdAt: "asc" } }) };
    };

    it("교사 1의 1반에 게시된 템플릿 4종(수행평가 고정행·포트폴리오 가변행·이미지 제출·관찰기록 표)이 있고 schema 검증을 통과한다", async () => {
      const { list } = await templates();
      expect(list.map((t) => [t.mode, t.published, t.archivedAt])).toEqual([
        ["assessment", true, null],
        ["portfolio", true, null],
        ["assessment", true, null],
        ["assessment", true, null],
      ]);
      const schemas = list.map((t) => {
        const parsed = parseTemplateSchema(t.schemaJson);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
        return parsed.value;
      });
      expect(schemas.map((x) => [x.mode, x.rowMode, x.rowCount ?? null])).toEqual([["assessment", "fixed", 5], ["portfolio", "growable", null], ["assessment", "fixed", 2], ["assessment", "fixed", 1]]);
      // 수행평가: 행마다 지정 문항(결정 T)이 이 강좌의 공개 문항이고, 풀이는 필수·점수와 의견은 교사 전용
      const [assessment, portfolio, images, observation] = schemas;
      const ref = assessment.columns.find((c) => c.type === "problem_ref");
      const presets = ref?.type === "problem_ref" ? Object.values(ref.presets ?? {}) : [];
      expect(presets).toHaveLength(5);
      expect(await db.problem.count({ where: { id: { in: presets }, published: true, unit: { course: { teacher: { email: "teacher@example.test" } } } } })).toBe(5);
      expect(assessment.columns.filter((c) => c.teacherOnly).map((c) => c.key)).toEqual(["score", "feedback"]);
      expect(assessment.columns.find((c) => c.key === "solution")).toMatchObject({ type: "long_text", required: true });
      expect(portfolio.columns.map((c) => c.type)).toEqual(["date", "text", "long_text", "image", "long_text"]);
      expect(images.columns[0]).toMatchObject({ type: "image", required: true, maxCount: 3 });
      expect(observation.columns.every((c) => c.teacherOnly)).toBe(true); // 학생 열이 없는 관찰기록 표
    });

    it("엔트리는 empty·draft·submitted·graded가 모두 있고, 가상 학생 이름은 '학생NN' 형식이다", async () => {
      const course = await courseOf("owner");
      const statuses = await db.sheetEntry.groupBy({ by: ["status"], where: { template: { courseId: course.id } }, _count: true });
      expect(Object.fromEntries(statuses.map((g) => [g.status, g._count > 0]))).toEqual({ empty: true, draft: true, submitted: true, graded: true });
      const owners = await db.student.findMany({ where: { sheetEntries: { some: {} } }, select: { name: true, courseId: true } });
      expect(owners.length).toBeGreaterThan(0);
      for (const student of owners) {
        expect(student.courseId).toBe(course.id);
        expect(student.name).toMatch(/^학생\d{2}$/);
      }
    });

    it("상태와 이력이 서비스 규칙대로다: 제출·채점 스냅숏, 재작성 허용 이력, 학생 칸 없는 교사 전용 값·점수·셀 메모", async () => {
      const course = await courseOf("owner");
      const entries = await db.sheetEntry.findMany({ where: { template: { courseId: course.id } }, include: { versions: true, template: true } });
      const reasonsOf = (status: string) => entries.filter((e) => e.status === status).flatMap((e) => e.versions.map((v) => v.reason));
      expect(reasonsOf("graded")).toContain("grade");
      expect(reasonsOf("submitted")).toContain("submit");
      expect(entries.some((e) => e.status === "draft" && e.reopenedAt !== null && e.versions.some((v) => v.reason === "reopen"))).toBe(true);
      expect(entries.some((e) => e.versions.some((v) => v.reason === "regrade"))).toBe(true); // 채점 뒤 의견 수정
      expect(entries.some((e) => e.score !== null)).toBe(true);
      expect(entries.some((e) => Object.keys((e.teacherJson as { cells?: object }).cells ?? {}).length > 0)).toBe(true);
      expect(await db.cellNote.count({ where: { entry: { template: { courseId: course.id } } } })).toBeGreaterThanOrEqual(3);
      for (const e of entries) {
        if (e.status === "graded" || e.status === "submitted") expect(e.submittedAt).not.toBeNull();
        if (e.status === "empty") expect(Object.keys(e.dataJson as object)).toEqual([]);
      }
      // 포트폴리오는 제출이 없어 empty·draft뿐이다
      expect(new Set(entries.filter((e) => e.template.mode === "portfolio").map((e) => e.status))).toEqual(new Set(["draft", "empty"]));
    });

    it("학생·교사 화면의 서비스가 시나리오를 채워 준다(학생에게는 3종만, 지정 문항이 열려 있고, 교사 목록에 상태 분포가 보인다)", async () => {
      const { course, list } = await templates();
      const student = await db.student.findFirstOrThrow({ where: { courseId: course.id, number: 1 } });
      const mine = await listMyEntries(student.id, course.id, []);
      expect(mine.map((m) => [m.template.mode, m.entry.status])).toEqual([["assessment", "graded"], ["portfolio", "draft"], ["assessment", "graded"]]); // 관찰기록 표는 학생에게 없다
      const refs = mine[0].entry.data.rows.map((r) => (r.cells.problem as { state: string } | undefined)?.state);
      expect(refs).toEqual(["open", "open", "open", "open", "open"]); // 행별 지정 문항(결정 T)
      for (const t of list) {
        const { entries } = await listTemplateEntries(course.teacherId, course.id, t.id);
        expect(entries.length).toBe(25);
      }
    });

    it("사진은 실제 png이고 첨부 행·파일이 있으며, 이미지 셀이 첨부 id를 가리킨다. 제출본에만 남은 사진(결정 Q)도 있다", async () => {
      const course = await courseOf("owner");
      const attachments = await db.entryAttachment.findMany({ where: { entry: { template: { courseId: course.id } } }, include: { entry: true } });
      expect(attachments.length).toBeGreaterThan(0);
      for (const a of attachments) {
        expect(a.mime).toBe("image/png");
        expect(a.size).toBeLessThan(20 * 1024);
        expect(a.storageKey).toMatch(/^entry\/[0-9a-f]{2}\/[0-9a-f-]{36}$/);
        const bytes = readFileSync(join(filesDir, a.storageKey));
        expect(bytes.length).toBe(a.size);
        expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      }
      const inCells = new Set(
        attachments.flatMap((a) =>
          ((a.entry.dataJson as { rows?: { cells: Record<string, unknown> }[] }).rows ?? []).flatMap((r) => Object.values(r.cells).flatMap((v) => (Array.isArray(v) ? (v as string[]) : []))),
        ),
      );
      expect(attachments.filter((a) => !inCells.has(a.id))).toHaveLength(1); // 05번 학생이 지운 사진: 셀에는 없고 제출본이 가리킨다
    });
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

  describe("4단계 시나리오(시간표·휴업일·AI·알림·감사 기록)", () => {
    const courseNo2 = () => db.course.findFirstOrThrow({ where: { teacher: { email: "teacher@example.test" }, classNo: 2, schoolYear: { year: 2027 } } });

    it("시간표·날짜 예외는 교사 1의 2반에만 있어 1반(화면 점검용)은 언제나 열려 있고, 2반은 수업 시간 밖에 닫힌다", async () => {
      const [one, two] = [await courseOf("owner"), await courseNo2()];
      for (const model of [db.accessWindow, db.accessOverride] as const) {
        expect(await (model.count as (a: object) => Promise<number>)({ where: { courseId: { not: two.id } } })).toBe(0);
      }
      const sunday = new Date("2027-03-14T12:00:00+09:00");
      expect(Object.values((await accessStatuses(one.id, sunday)).tabs).map((t) => t.open)).toEqual([true, true, true, true, true]);
      const { tabs: closed } = await accessStatuses(two.id, sunday);
      expect([closed.assessment.open, closed.ai.open, closed.materials.open]).toEqual([false, false, true]);
      expect((await accessStatuses(two.id, new Date("2027-03-08T09:10:00+09:00"))).tabs.assessment.open).toBe(true); // 월 1교시
      expect((await accessStatuses(two.id, new Date("2027-03-15T09:10:00+09:00"))).tabs.assessment.open).toBe(false); // 날짜 예외
    });

    it("휴업일은 시드 학년도 안이고, AI는 교사 1의 1반만 켜져 있으며 학교 전체 설정·일일 사용량은 건드리지 않는다", async () => {
      const year = await db.schoolYear.findUniqueOrThrow({ where: { year: 2027 }, include: { closures: true } });
      expect(year.closures.length).toBeGreaterThanOrEqual(2);
      for (const c of year.closures) {
        expect(c.startsOn >= year.startsOn && c.endsOn <= year.endsOn).toBe(true);
      }
      expect((await db.aiSettings.findMany()).map((s) => [s.courseId, s.enabled])).toEqual([[(await courseOf("owner")).id, true]]);
      expect(await db.aiGlobal.count()).toBe(0);
      expect(await db.aiUsageDaily.count()).toBe(0);
    });

    it("AI 대화 예시는 두 학생의 것이고 각자 자기 것만 보이며, 지난 날짜라 오늘의 질문 횟수를 쓰지 않는다", async () => {
      const course = await courseOf("owner");
      const students = await db.student.findMany({ where: { courseId: course.id, number: { in: [1, 2] } }, orderBy: { number: "asc" } });
      for (const student of students) {
        const threads = await listMyThreads({ studentId: student.id, courseId: course.id }, null);
        expect(threads).toHaveLength(1);
        expect(threads[0].messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      }
      expect(await db.aiMessage.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } } })).toBe(0);
    });

    it("알림과 감사 기록은 두 교사의 것이 따로 있고 가상 번호·이름만 담는다", async () => {
      const teachers = await db.teacher.findMany({ include: { notifications: { include: { course: true } } } });
      for (const teacher of teachers) {
        expect(teacher.notifications.length, teacher.email).toBeGreaterThan(0);
        for (const n of teacher.notifications) {
          if (n.course) expect(n.course.teacherId).toBe(teacher.id);
          if (n.readAt) expect(n.readAt >= n.createdAt, "생기기 전에 읽은 알림").toBe(true);
        }
      }
      expect(new Set(teachers.flatMap((t) => t.notifications.map((n) => n.kind)))).toEqual(new Set(["duplicate_session", "ai_budget"]));
      const logs = await db.auditLog.findMany({ where: { target: { startsWith: "seed:" } } });
      expect(new Set(logs.map((l) => l.action))).toEqual(new Set(["access.windows", "access.override", "ai.settings", "school_closure.create", "teacher.login"]));
      for (const teacher of teachers) expect(logs.some((l) => l.actorId === teacher.id)).toBe(true);
    });
  });

  it("다시 실행하면 중복 없이 같은 행 수로 다시 만들어지고, 이전 파일은 지워지며 코드는 새로 발급된다", async () => {
    const before = await counts();
    expect(before).toEqual({ teachers: 2, years: 1, courses: 4, students: 100, materials: 8, materialFiles: 13, units: 4, problems: 18, blobs: 10, sheetTemplates: 4, sheetEntries: 35, entryAttachments: 31, accessWindows: 4, accessOverrides: 2, schoolClosures: 2, aiSettings: 1, aiThreads: 2, aiMessages: 4, notifications: 4, seedAudit: 6 });
    const filesBefore = storedFiles();
    // 시드 학생을 묶어 둔 상태(ADR 0038)에서도 다시 만들 수 있어야 한다.
    const [first] = await db.course.findMany({ where: { teacher: { email: "teacher@example.test" }, schoolYear: { year: 2027 } }, include: { students: { take: 1 } } });
    const second = await db.course.create({ data: { schoolYearId: first.schoolYearId, teacherId: first.teacherId, subject: "과학", grade: 1, classNo: 1 } });
    const other = await db.student.create({ data: { courseId: second.id, number: 1, codeHash: "seed-link-test", codeIssuedAt: new Date() } });
    const scope = { teacherId: first.teacherId, schoolYearId: first.schoolYearId };
    const { id: linkId } = await db.studentLink.create({ data: scope });
    await db.studentLinkMember.createMany({ data: [first.students[0], other].map((s) => ({ ...scope, linkId, studentId: s.id, courseId: s.courseId })) });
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

  /** 시드 학년도(2027) 밖에 시드 교사가 직접 만든 시트 데이터(엔트리 1·첨부 행 1·파일 1). studentOf를 주면 그 시드 학생의 엔트리로 만든다. */
  async function makeOutsideSheet(studentOf?: string) {
    const teacher = await db.teacher.findUniqueOrThrow({ where: { email: "teacher@example.test" } });
    const year = await db.schoolYear.create({ data: { year: 2028, startsOn: new Date("2028-03-02"), endsOn: new Date("2029-02-28") } });
    const course = await db.course.create({ data: { schoolYearId: year.id, teacherId: teacher.id, subject: "수학", grade: 2, classNo: 1 } });
    const student = studentOf
      ? { id: studentOf }
      : await db.student.create({ data: { courseId: course.id, number: 1, name: "학생01", codeHash: `keep-${randomUUID()}`, codeIssuedAt: new Date() } });
    const schema = { version: 1, mode: "portfolio", layout: "rows", rowMode: "growable", columns: [{ key: "memo", label: "메모", type: "text" }] };
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: "직접 만든 표", mode: "portfolio", schemaJson: schema, version: 1 } });
    const entry = await db.sheetEntry.create({
      data: { templateId: template.id, studentId: student.id, status: "draft", version: 1, lastSavedAt: new Date(), dataJson: { rows: [{ id: "a", cells: { memo: "남아야 함" } }] } },
    });
    const key = `entry/ab/${randomUUID()}`;
    mkdirSync(join(filesDir, "entry", "ab"), { recursive: true });
    writeFileSync(join(filesDir, key), "keep");
    await db.entryAttachment.create({
      data: { entryId: entry.id, studentId: student.id, columnKey: "memo", rowId: "a", storageKey: key, originalName: "keep.png", mime: "image/png", size: 4, sha256: "0".repeat(64) },
    });
    return {
      course, entry, key,
      cleanup: async () => {
        await db.entryAttachment.deleteMany({ where: { entryId: entry.id } });
        await db.sheetEntry.delete({ where: { id: entry.id } });
        await db.sheetTemplate.delete({ where: { id: template.id } });
        if (!studentOf) await db.student.delete({ where: { id: student.id } });
        await db.course.delete({ where: { id: course.id } });
        await db.schoolYear.delete({ where: { id: year.id } });
        rmSync(join(filesDir, key), { force: true });
      },
    };
  }

  it("다시 실행해도 시드 학년도 밖의 시트 데이터(시드 교사가 직접 만든 것)는 엔트리·첨부 행·파일까지 그대로 남는다", async () => {
    const outside = await makeOutsideSheet();
    try {
      const before = await counts();
      const result = runSeed({ NODE_ENV: "development" }, join(workDir, "keep.json"));
      expect(result.status).toBe(0);
      expect(await counts()).toEqual(before); // 시드 쪽 행 수는 같고 직접 만든 것은 그대로
      expect(await db.sheetEntry.findUnique({ where: { id: outside.entry.id } })).not.toBeNull();
      expect(await db.entryAttachment.count({ where: { entryId: outside.entry.id } })).toBe(1);
      expect(readFileSync(join(filesDir, outside.key), "utf8")).toBe("keep");
    } finally {
      await outside.cleanup();
    }
  });

  it("clearSheetSeed는 시드 범위 밖 강좌 id를 받아도 지우지 않는다", async () => {
    const outside = await makeOutsideSheet();
    try {
      const keys = await db.$transaction((tx) => clearSheetSeed(tx as never, [outside.course.id], { year: 2027, emails: ["teacher@example.test", "teacher2@example.test"] }));
      expect(keys).toEqual([]);
      expect(await db.sheetEntry.count({ where: { id: outside.entry.id } })).toBe(1);
      expect(await db.entryAttachment.count({ where: { entryId: outside.entry.id } })).toBe(1);
      expect(await db.sheetTemplate.count({ where: { courseId: outside.course.id } })).toBe(1);
    } finally {
      await outside.cleanup();
    }
  });

  it("지우는 도중 실패하면(시드 학생을 가리키는 시드 밖 엔트리가 RESTRICT) 종료 코드가 0이 아니고 시드 사진 행·파일은 그대로다", async () => {
    const seedStudent = await db.student.findFirstOrThrow({ where: { course: { schoolYear: { year: 2027 }, teacher: { email: "teacher@example.test" }, classNo: 1 }, number: 20 } });
    const outside = await makeOutsideSheet(seedStudent.id);
    try {
      const before = await counts();
      const filesBefore = storedFiles();
      const photoIds = (await db.entryAttachment.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((a) => a.id);
      const result = runSeed({ NODE_ENV: "development" }, join(workDir, "fail.json"));
      expect(result.status).not.toBe(0);
      expect(await counts()).toEqual(before);
      expect(storedFiles()).toEqual(filesBefore); // 롤백된 행이 가리키는 파일은 지워지지 않는다
      expect((await db.entryAttachment.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((a) => a.id)).toEqual(photoIds);
    } finally {
      await outside.cleanup();
    }
  });

  it("사진 올리기 한도 기록(login_attempts)은 학생과 함께 지워져 다시 실행해도 쌓이지 않는다", async () => {
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET); // 한도 키는 이 비밀로 만든다(시드 프로세스와 같은 값)
    const uploadKeys = async () => db.loginAttempt.count({ where: { key: { in: (await db.student.findMany({ select: { id: true } })).map((st) => limitKey("student:attachment-upload", st.id)) } } });
    expect(await uploadKeys()).toBeGreaterThan(0); // 시드가 사진을 올리며 남긴 기록
    const total = await db.loginAttempt.count();
    expect(runSeed({ NODE_ENV: "development" }, join(workDir, "limits.json")).status).toBe(0);
    expect(await db.loginAttempt.count()).toBe(total); // 이전 학생의 기록이 지워지고 새 학생의 기록이 같은 수만큼 생긴다
    vi.unstubAllEnvs();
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
