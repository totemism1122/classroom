import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as photosGet } from "@/app/api/courses/[courseId]/my-work-photos.zip/route";
import { GET as xlsxGet } from "@/app/api/courses/[courseId]/my-work.xlsx/route";
import { db } from "@/lib/db";
import { eraseByOperator } from "@/modules/courses/erasure";
import { createSession } from "@/modules/auth/session";
import { LIMITS } from "@/modules/sheets/types";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";
import { seedAi, seedWork } from "./support/student-data";

// 학생 본인의 "내 작성 자료" 내려받기(이슈 189, ADR 0028 7절). 라우트 핸들러를 실제 DB·실제 디스크로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ closed: new Set<string>() }));
vi.mock("@/modules/access", () => ({ isOpen: async (courseId: string) => !access.closed.has(courseId) }));
// 자료를 읽은 뒤·감사를 쓰기 전에 끼어들 자리
const hook = vi.hoisted(() => ({ afterLoad: null as null | (() => Promise<unknown>), afterZip: null as null | (() => Promise<unknown>) }));
vi.mock("@/modules/sheets/export-images", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/sheets/export-images")>();
  return {
    ...actual,
    openImageZip: async (images: Parameters<typeof actual.openImageZip>[0]) => {
      const zip = await actual.openImageZip(images);
      await hook.afterZip?.(); // 사진 파일이 있을 때 연 zip
      return zip;
    },
  };
});
vi.mock("@/modules/sheets/student-export-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/sheets/student-export-data")>();
  return {
    loadMyWork: async (studentId: string) => {
      const work = await actual.loadMyWork(studentId);
      await hook.afterLoad?.();
      return work;
    },
  };
});

const call = routeCaller((token) => (cookie.token = token));
let world: World;
let oldCourse: { id: string };
let filesDir: string;
let st: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-mywork-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
  world = await makeWorld();
  oldCourse = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 3 });
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  cookie.token = undefined;
  access.closed.clear();
  hook.afterLoad = null;
  hook.afterZip = null;
  await resetRuntime();
  st = (await createSession({ studentId: world.studentA1.id })).token;
});

const get = (handler: typeof xlsxGet, name: string, query = "", as = st) => {
  const courseId = world.courseA.id;
  return call(handler, "GET", `/api/courses/${courseId}/${name}${query}`, { as, params: { courseId } });
};
const xlsx = (query = "", as = st) => get(xlsxGet, "my-work.xlsx", query, as);
const photos = (query = "", as = st) => get(photosGet, "my-work-photos.zip", query, as);

/** 모든 시트의 글자와 메모를 한 문자열로. */
async function read(res: Response) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await res.arrayBuffer());
  const texts: string[] = [];
  const cells: ExcelJS.Cell[] = [];
  book.eachSheet((sheet) => {
    texts.push(sheet.name);
    sheet.eachRow((row) =>
      row.eachCell((cell) => {
        cells.push(cell);
        texts.push(String(cell.value));
        if (cell.note) texts.push(JSON.stringify(cell.note));
      }),
    );
  });
  return { book, cells, text: texts.join("\n") };
}

const mine = (title: string, extra: Partial<Parameters<typeof seedWork>[0]> = {}) =>
  seedWork({ studentId: world.studentA1.id, courseId: world.courseA.id, teacherId: world.teacherA.id, title, ...extra });

describe("내려받기 내용", () => {
  it("내 표·메모·AI 대화·사진 이름만 담는다: 점수·교사 열·숨긴 열·제출 이력·다른 학생 자료는 없다", async () => {
    const graded = await mine("채점된 과제", { text: "내글-채점" });
    const draft = await mine("쓰는 과제", { status: "draft", text: "내글-임시" });
    const moved = await mine("옛 강좌 과제", { courseId: oldCourse.id, mode: "portfolio", status: "draft", text: "내글-옛" });
    const archived = await mine("보관 과제", { archived: true, text: "내글-보관" });
    const hidden = await mine("게시 내린 과제", { published: false, text: "내글-비게시" });
    const other = await seedWork({ studentId: world.studentA2.id, courseId: world.courseA.id, teacherId: world.teacherA.id, title: "옆 학생", text: "남의글" });
    await seedAi({ studentId: world.studentA1.id, courseId: world.courseA.id, question: "내 질문", answer: "=HYPERLINK(1)" });
    await seedAi({ studentId: world.studentA1.id, courseId: oldCourse.id, question: "옛 질문", answer: "+옛 답" });
    await seedAi({ studentId: world.studentA2.id, courseId: world.courseA.id, question: "남의 질문", answer: "남의 답" });

    const res = await xlsx();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(decodeURIComponent(res.headers.get("content-disposition")!)).toContain("내작성자료");
    const { text, cells } = await read(res);
    for (const wanted of [graded.text, draft.text, moved.text, archived.text, "내 질문", "옛 질문", "=HYPERLINK(1)", "가학생", `메모-${graded.text}`, `메모-${moved.text}`, "게시를 내린 과제 1개", "지우세요"]) expect(text).toContain(wanted);
    // assessment는 채점 전 메모가 없다
    expect(text).not.toContain(`메모-${draft.text}`);
    for (const banned of [hidden.text, other.text, "남의 질문", "남의 답", "나학생", "교사점수", "숨긴열", "숨김-", "이력-", "93", "0.001", "게시 내린 과제\n"]) expect(text).not.toContain(banned);
    for (const value of ["=HYPERLINK(1)", "+옛 답"]) expect(cells.find((c) => c.value === value)?.numFmt).toBe("@");

    const zip = await photos();
    expect(zip.status).toBe(200);
    expect(zip.headers.get("cache-control")).toBe("private, no-store");
    const files = Object.values((await JSZip.loadAsync(await zip.arrayBuffer())).files);
    expect(files).toHaveLength(4); // 채점·임시·옛·보관. 게시 내린 과제와 옆 학생 사진은 없다
    for (const file of files) expect(text).toContain(file.name);

    const audit = await db.auditLog.findMany({ where: { action: "student.self_export" } });
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ actorType: "student", actorId: world.studentA1.id, courseId: world.courseA.id, target: null, meta: null });
  });

  it("답 없는 질문 다음 줄에만 (답을 받지 못했습니다)를 붙이고 저장 자료는 그대로다(이슈 264)", async () => {
    const studentId = world.studentA1.id;
    const courseId = world.courseA.id;
    const thread = await seedAi({ studentId, courseId, question: "답한 질문", answer: "답" });
    await db.aiMessage.create({ data: { threadId: thread.id, courseId, studentId, role: "user", content: "답 없는 질문", createdAt: new Date("2094-12-01T03:01:00Z") } });
    const before = await db.aiMessage.count();
    const { book } = await read(await xlsx());
    const rows: string[][] = [];
    book.getWorksheet("AI 대화")!.eachRow((row) => rows.push([String(row.getCell(4).value), String(row.getCell(5).value)]));
    const at = rows.findIndex(([, content]) => content === "답 없는 질문");
    expect(rows[at + 1]).toEqual(["AI", "(답을 받지 못했습니다)"]);
    expect(rows.filter(([, content]) => content === "(답을 받지 못했습니다)")).toHaveLength(1);
    expect(await db.aiMessage.count()).toBe(before);
  });

  it("닫힌 수행평가(이동 전 강좌 것은 그 강좌의 시간표)는 표와 사진에서 빠진다", async () => {
    const now = await mine("지금 평가", { text: "내글-지금" });
    const old = await mine("옛 평가", { courseId: oldCourse.id, text: "내글-옛평가" });
    const folio = await mine("포트", { mode: "portfolio", text: "내글-포트" });
    access.closed.add(oldCourse.id);
    let { text } = await read(await xlsx());
    expect(text).toContain(now.text);
    expect(text).not.toContain(old.text);
    expect(text).toContain("지금은 닫혀 있어 빠졌습니다");

    access.closed.add(world.courseA.id);
    ({ text } = await read(await xlsx()));
    expect(text).not.toContain(now.text);
    expect(text).toContain(folio.text);
    const files = Object.values((await JSZip.loadAsync(await (await photos()).arrayBuffer())).files);
    expect(files).toHaveLength(1);
  });

  it("사진이 없으면 zip은 404, ?check=1은 파일 없이 답한다. 교사·다른 강좌·무세션은 거부된다", async () => {
    expect((await photos()).status).toBe(404);
    expect((await photos("?check=1")).status).toBe(404);
    const ok = await xlsx("?check=1");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(await db.auditLog.count()).toBe(0);
    const teacher = (await createSession({ teacherId: world.teacherA.id })).token;
    const stranger = (await createSession({ studentId: world.studentB1.id })).token;
    for (const [as, status] of [[teacher, 403], [stranger, 403], ["", 401]] as const) {
      expect((await xlsx("", as)).status).toBe(status);
      expect((await photos("", as)).status).toBe(status);
    }
  });
});

describe("내려받는 중의 삭제·깨지는 글자", () => {
  it("셀 메모의 XML 금지 문자는 걸러서 comments XML이 깨지지 않는다", async () => {
    const student = await makeStudent({ course: world.courseA, number: 41 });
    const work = await seedWork({ studentId: student.id, courseId: world.courseA.id, teacherId: world.teacherA.id, title: "메모 과제" });
    await db.cellNote.updateMany({ where: { entryId: work.entry.id }, data: { body: "앞\uFFFE\uFFFF뒤" } });
    const res = await xlsx("", (await createSession({ studentId: student.id })).token);
    expect(res.status).toBe(200);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    const comments = await Promise.all(Object.keys(zip.files).filter((n) => /comments\d*\.xml$/.test(n)).map((n) => zip.files[n].async("string")));
    expect(comments.join("")).toContain("앞뒤");
    expect(comments.join("")).not.toMatch(/[\uFFFE\uFFFF]/);
  });

  it.each([
    ["xlsx", xlsx, 42, "afterLoad"],
    ["사진 zip", photos, 43, "afterZip"],
  ] as const)("%s: 자료를 읽은 뒤 삭제가 끝나면 내보내지 않고, 감사 기록에 지운 학생 id가 다시 남지 않는다", async (_name, download, number, at) => {
    const student = await makeStudent({ course: world.courseA, number });
    await seedWork({ studentId: student.id, courseId: world.courseA.id, teacherId: world.teacherA.id, title: "삭제 경합" });
    const token = (await createSession({ studentId: student.id })).token;
    const row = await db.student.findUniqueOrThrow({ where: { id: student.id } });
    hook[at] = () => eraseByOperator(student.id, row.name ? `${number} ${row.name}` : String(number));
    const res = await download("", token);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(await db.auditLog.count({ where: { actorId: student.id } })).toBe(0);
  });
});

describe("상한", () => {
  it("?check=1도 학생당 동시 1건이고, 확인이 끝난 직후의 내려받기는 거절되지 않는다", async () => {
    await mine("확인 과제");
    const results = await Promise.all(Array.from({ length: 40 }, () => xlsx("?check=1")));
    const passed = results.filter((r) => r.status === 200);
    expect(passed.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThan(40);
    for (const res of results.filter((r) => r.status !== 200)) expect(await errorCode(res)).toBe("export_busy");
    expect((await xlsx("?check=1")).status).toBe(200);
    expect((await xlsx()).status).toBe(200);
  });

  it("10분에 3회를 넘으면 429와 Retry-After", async () => {
    await mine("과제");
    for (let i = 0; i < 3; i++) expect((await xlsx()).status).toBe(200);
    for (const res of [await xlsx(), await photos(), await xlsx("?check=1")]) {
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    }
  });

  it("학생당 동시 1건, 전체 동시 2건: zip을 받는 동안 429 export_busy", async () => {
    const big = Buffer.alloc(4 * 1024 * 1024); // 다 받기 전에는 응답 스트림이 끝나지 않는 크기
    await mine("과제", { photo: big });
    const extra = await makeStudent({ course: world.courseA, number: 30 });
    await seedWork({ studentId: extra.id, courseId: world.courseA.id, teacherId: world.teacherA.id });
    await seedWork({ studentId: world.studentA2.id, courseId: world.courseA.id, teacherId: world.teacherA.id, photo: big });
    const st2 = (await createSession({ studentId: world.studentA2.id })).token;
    const st3 = (await createSession({ studentId: extra.id })).token;

    const first = await photos();
    expect(first.status).toBe(200);
    for (const res of [await xlsx(), await photos()]) {
      expect(res.status).toBe(429);
      expect(await errorCode(res)).toBe("export_busy");
      expect(res.headers.get("retry-after")).toBeTruthy();
    }
    const second = await photos("", st2);
    expect(second.status).toBe(200);
    const third = await xlsx("", st3);
    expect(await errorCode(third)).toBe("export_busy");
    await first.arrayBuffer();
    await second.arrayBuffer();
    expect((await xlsx("", st3)).status).toBe(200);
  });

  it("셀 수가 상한을 넘으면 413", async () => {
    await mine("과제");
    const limit = LIMITS.exportCells;
    (LIMITS as { exportCells: number }).exportCells = 3;
    try {
      const res = await xlsx();
      expect(res.status).toBe(413);
      expect(await errorCode(res)).toBe("export_too_large");
    } finally {
      (LIMITS as { exportCells: number }).exportCells = limit;
    }
  });
});
