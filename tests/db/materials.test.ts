import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as uploadPost } from "@/app/api/admin/courses/[courseId]/files/route";
import { GET as materialGet, DELETE as materialDelete, PATCH as materialPatch } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/route";
import { PATCH as fileRename, DELETE as fileDelete } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/files/[fileId]/route";
import { POST as recheckPost } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/files/[fileId]/recheck/route";
import { POST as attachPost, PATCH as reorderPatch } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/files/route";
import { GET as materialsGet, POST as materialsPost } from "@/app/api/admin/courses/[courseId]/materials/route";
import { GET as studentMaterialGet } from "@/app/api/courses/[courseId]/materials/[materialId]/route";
import { GET as studentMaterialsGet } from "@/app/api/courses/[courseId]/materials/route";
import { GET as studentFileGet } from "@/app/api/courses/[courseId]/files/[fileId]/route";
import { API_CSP } from "@/lib/csp";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { enqueueConvert } from "@/modules/files/convert-queue";
import { newStorageKey, pathForKey } from "@/modules/files/storage";
import { GDOC_CHECK_RULE } from "@/modules/materials/gdoc-check";
import { MAX_FILES_PER_MATERIAL } from "@/modules/materials/limits";
import { MARKDOWN_LIMITS } from "@/modules/problems/render";
import { listRecentMaterials, type FileView, type MaterialDetail, type MaterialSummary, type StudentMaterialDetail, type StudentMaterialSummary } from "@/modules/materials/service";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeWorld, whilePasswordChangePending, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { resetDb, resetRuntime } from "./support/reset";

// 자료 게시판 API(이슈 #49, ADR 0018). 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다. 구글 문서 공개 검사의 fetch는 전역 fetch를 바꿔 끼운다(실제 네트워크 요청 없음).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/files/convert-queue", () => ({ enqueueConvert: vi.fn(async () => undefined) })); // 큐 연결 없이 등록 호출만 본다
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));

const DOC_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aBcD";
const GDOC_URL = `https://docs.google.com/document/d/${DOC_ID}/edit?usp=sharing`;
const GDOC_PREVIEW = `https://docs.google.com/document/d/${DOC_ID}/preview`;
const YT_URL = "https://youtu.be/dQw4w9WgXcQ";
const YT_WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

let world: World;
let courseA2: { id: string }; // 교사 A의 두 번째 강좌
let courseRO: { id: string }; // 교사 A의 읽기 전용 학년도 강좌
let filesDir: string;
let sA: string;
let sB: string;
let stA: string;
let stB: string;

// 구글 문서 HEAD 검사 대용: 기본은 200(공개). 시험이 mockImplementation으로 바꾼다.
const headFetch = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>();

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-materials-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET); // 구글 문서 검사의 분당 한도 키(rate-limit)가 쓴다
  await resetDb();
  world = await makeWorld();
  courseA2 = await makeCourse({ teacher: world.teacherA, year: world.year, classNo: 7 });
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  vi.mocked(enqueueConvert).mockClear();
  headFetch.mockReset();
  headFetch.mockImplementation(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", headFetch);
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

// ---- 요청 도우미 ----
const base = (courseId: string) => `/api/admin/courses/${courseId}/materials`;
const listReq = (as: string | undefined, courseId: string) => call(materialsGet, "GET", base(courseId), { as, params: { courseId } });
const createReq = (as: string | undefined, courseId: string, body: unknown, extra: { type?: string | null; origin?: string } = {}) =>
  call(materialsPost, "POST", base(courseId), { as, params: { courseId }, body, ...extra });
const detailReq = (as: string | undefined, courseId: string, materialId: string) =>
  call(materialGet, "GET", `${base(courseId)}/${materialId}`, { as, params: { courseId, materialId } });
const patchReq = (as: string | undefined, courseId: string, materialId: string, body: unknown) =>
  call(materialPatch, "PATCH", `${base(courseId)}/${materialId}`, { as, params: { courseId, materialId }, body });
const deleteReq = (as: string | undefined, courseId: string, materialId: string) =>
  call(materialDelete, "DELETE", `${base(courseId)}/${materialId}`, { as, params: { courseId, materialId } });
const attachReq = (as: string | undefined, courseId: string, materialId: string, body: unknown) =>
  call(attachPost, "POST", `${base(courseId)}/${materialId}/files`, { as, params: { courseId, materialId }, body });
const uploadReq = (as: string | undefined, courseId: string, materialId: string, name: string | null, bytes: Buffer, extra: { origin?: string } = {}) =>
  call(attachPost, "POST", `${base(courseId)}/${materialId}/files`, {
    as,
    params: { courseId, materialId },
    query: name === null ? "" : `?name=${encodeURIComponent(name)}`,
    raw: bytes as BodyInit,
    type: "application/octet-stream",
    ...extra,
  });
const reorderReq = (as: string | undefined, courseId: string, materialId: string, order: string[]) =>
  call(reorderPatch, "PATCH", `${base(courseId)}/${materialId}/files`, { as, params: { courseId, materialId }, body: { order } });
const renameReq = (as: string | undefined, courseId: string, materialId: string, fileId: string, title: string) =>
  call(fileRename, "PATCH", `${base(courseId)}/${materialId}/files/${fileId}`, { as, params: { courseId, materialId, fileId }, body: { title } });
const removeReq = (as: string | undefined, courseId: string, materialId: string, fileId: string) =>
  call(fileDelete, "DELETE", `${base(courseId)}/${materialId}/files/${fileId}`, { as, params: { courseId, materialId, fileId } });
const recheckReq = (as: string | undefined, courseId: string, materialId: string, fileId: string) =>
  call(recheckPost, "POST", `${base(courseId)}/${materialId}/files/${fileId}/recheck`, { as, params: { courseId, materialId, fileId }, empty: true });
const studentList = (as: string | undefined, courseId: string) => call(studentMaterialsGet, "GET", `/api/courses/${courseId}/materials`, { as, params: { courseId } });
const studentDetail = (as: string | undefined, courseId: string, materialId: string) =>
  call(studentMaterialGet, "GET", `/api/courses/${courseId}/materials/${materialId}`, { as, params: { courseId, materialId } });
const studentFile = (as: string | undefined, courseId: string, fileId: string) =>
  call(studentFileGet, "GET", `/api/courses/${courseId}/files/${fileId}`, { as, params: { courseId, fileId } });
/** 범용 업로드(POST …/files)로 blob만 올린다. */
const genericUpload = (as: string, courseId: string, name: string, bytes: Buffer) =>
  call(uploadPost, "POST", `/api/admin/courses/${courseId}/files`, { as, params: { courseId }, query: `?name=${encodeURIComponent(name)}`, raw: bytes as BodyInit, type: "application/octet-stream" });

const material = async (res: Response) => (await json<{ material: MaterialDetail }>(res)).material;
const fileOf = async (res: Response) => (await json<{ file: FileView }>(res)).file;

/** DB에 바로 자료를 만든다(API를 거치지 않는 준비). */
const seedMaterial = (courseId: string, data: { title?: string; published?: boolean; pinned?: boolean; createdAt?: Date; bodyMd?: string; category?: "video" | "document" } = {}) =>
  db.material.create({ data: { courseId, category: "document", ...data, title: data.title ?? "자료" } });

/** blob 행과 디스크 파일을 만든다. */
async function seedBlob(teacherId: string, name = "a.pdf", mime = "application/pdf") {
  const storageKey = newStorageKey();
  const path = pathForKey(storageKey);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "%PDF-1.4 seed");
  return db.fileBlob.create({ data: { storageKey, originalName: name, mime, size: 13, sha256: "a".repeat(64), createdByTeacherId: teacherId } });
}
const seedBlobFile = async (materialId: string, blobId: string, kind: "pdf" | "docx" = "pdf", title = "첨부") =>
  db.materialFile.create({ data: { materialId, kind, title, blobId } });
const seedLinkFile = (materialId: string, over: { kind?: "gdoc_link" | "video_link"; externalUrl?: string; linkPublic?: boolean | null; sort?: number } = {}) =>
  db.materialFile.create({
    data: {
      materialId,
      kind: over.kind ?? "gdoc_link",
      title: "링크",
      externalUrl: over.externalUrl ?? GDOC_PREVIEW,
      linkPublic: over.kind === "video_link" ? null : over.linkPublic === undefined ? true : over.linkPublic,
      sort: over.sort ?? 0,
    },
  });

const storedFiles = () => readdirSync(filesDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
const noLeftovers = async () => {
  expect(await db.fileBlob.count(), "blob 행").toBe(0);
  expect(storedFiles(), "디스크에 남은 파일").toEqual([]);
};

describe("자료 CRUD", () => {
  it("만들기: 201, 비공개·고정 아님이 기본이고 본문은 비어 있다", async () => {
    const res = await createReq(sA, world.courseA.id, { category: "document", title: "  1단원 안내  " });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const created = await material(res);
    expect(created).toMatchObject({ category: "document", title: "1단원 안내", bodyMd: "", pinned: false, published: false, copiedFromId: null, files: [] });
    const row = await db.material.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.courseId).toBe(world.courseA.id);
  });

  it("목록은 고정 글이 먼저, 그다음 최신순이고 공개·미공개를 모두 담는다(본문은 싣지 않는다)", async () => {
    const t = (n: number) => new Date(`2026-10-0${n}T00:00:00Z`);
    const old = await seedMaterial(world.courseA.id, { title: "오래된 글", published: true, createdAt: t(1) });
    const pinned = await seedMaterial(world.courseA.id, { title: "고정 글", published: true, pinned: true, createdAt: t(2) });
    const draft = await seedMaterial(world.courseA.id, { title: "초안", published: false, createdAt: t(4), bodyMd: "본문" });
    const fresh = await seedMaterial(world.courseA.id, { title: "새 글", published: true, createdAt: t(3) });
    await seedMaterial(world.courseB.id, { title: "다른 강좌" });
    const res = await listReq(sA, world.courseA.id);
    expect(res.status).toBe(200);
    const { materials } = await json<{ materials: MaterialSummary[] }>(res);
    expect(materials.map((m) => m.id)).toEqual([pinned.id, draft.id, fresh.id, old.id]);
    expect(materials[1]).not.toHaveProperty("bodyMd");
    expect(materials[1].published).toBe(false);
  });

  it("한 건 읽기는 본문과 첨부를 담는다", async () => {
    const m = await seedMaterial(world.courseA.id, { bodyMd: "# 안내" });
    const blob = await seedBlob(world.teacherA.id, "수업.pdf");
    await seedBlobFile(m.id, blob.id, "pdf", "수업 자료");
    await seedLinkFile(m.id, { sort: 1 });
    const detail = await material(await detailReq(sA, world.courseA.id, m.id));
    expect(detail.bodyMd).toBe("# 안내");
    expect(detail.files.map((f) => [f.kind, f.title])).toEqual([
      ["pdf", "수업 자료"],
      ["gdoc_link", "링크"],
    ]);
    expect(detail.files[0].blob).toEqual({ name: "수업.pdf", size: 13, mime: "application/pdf", status: "none", preview: false });
    expect(detail.files[1]).toMatchObject({ blob: null, linkPublic: true, link: { provider: "gdoc", embedUrl: GDOC_PREVIEW, openUrl: GDOC_PREVIEW, url: GDOC_PREVIEW } });
  });

  it("저장된 링크 주소가 손상돼 해석되지 않아도 그 첨부만 link: null이고 목록·한 건·학생 응답은 정상이다 (오류는 기록한다)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const m = await seedMaterial(world.courseA.id, { published: true });
      const good = await seedLinkFile(m.id, { sort: 0 });
      const bad = await seedLinkFile(m.id, { sort: 1, externalUrl: "https://evil.example/not-a-supported-link" });
      const teacherList = await json<{ materials: MaterialSummary[] }>(await listReq(sA, world.courseA.id));
      expect(teacherList.materials[0].files.map((f) => [f.id, f.link === null])).toEqual([[good.id, false], [bad.id, true]]);
      expect((await material(await detailReq(sA, world.courseA.id, m.id))).files[1]).toMatchObject({ id: bad.id, link: null, kind: "gdoc_link" });
      const student = (await json<{ material: StudentMaterialDetail }>(await studentDetail(stA, world.courseA.id, m.id))).material;
      expect(student.files.map((f) => f.link === null)).toEqual([false, true]);
      expect(error).toHaveBeenCalledWith("저장된 링크를 해석하지 못했습니다", bad.id, expect.anything());
    } finally {
      error.mockRestore();
    }
  });

  it("수정: 보낸 필드만 바뀌고 updatedAt이 갱신된다", async () => {
    const m = await seedMaterial(world.courseA.id, { title: "처음", bodyMd: "본문", published: false });
    const before = (await db.material.findUniqueOrThrow({ where: { id: m.id } })).updatedAt;
    const res = await patchReq(sA, world.courseA.id, m.id, { published: true, pinned: true });
    expect(res.status).toBe(200);
    expect(await material(res)).toMatchObject({ title: "처음", bodyMd: "본문", published: true, pinned: true });
    const patched = await material(await patchReq(sA, world.courseA.id, m.id, { title: "바뀜", bodyMd: "새 본문" }));
    expect(patched).toMatchObject({ title: "바뀜", bodyMd: "새 본문", published: true });
    expect(new Date(patched.updatedAt).getTime()).toBeGreaterThan(before.getTime());
  });

  it("분류: 만들 때 고른 값을 저장하고, 수정으로 바꿀 수 있으며, 교사·학생의 목록과 한 건에 실린다", async () => {
    const created = await material(await createReq(sA, world.courseA.id, { category: "video", title: "영상 글", published: true }));
    expect(created.category).toBe("video");
    const list = await json<{ materials: MaterialSummary[] }>(await listReq(sA, world.courseA.id));
    expect(list.materials.map((m) => m.category)).toEqual(["video"]);
    const student = await json<{ materials: { category: string }[] }>(await studentList(stA, world.courseA.id));
    expect(student.materials.map((m) => m.category)).toEqual(["video"]);
    expect((await material(await patchReq(sA, world.courseA.id, created.id, { category: "document" }))).category).toBe("document");
    expect((await json<{ material: StudentMaterialDetail }>(await studentDetail(stA, world.courseA.id, created.id))).material.category).toBe("document");
    // 분류를 보내지 않은 수정은 분류를 바꾸지 않는다
    expect((await material(await patchReq(sA, world.courseA.id, created.id, { pinned: true }))).category).toBe("document");
  });

  it("분류: 만들 때 빠졌거나 모르는 값이면 400이고 글이 생기지 않으며, 수정의 모르는 값·null도 400이다", async () => {
    for (const category of [undefined, null, "", "audio", "VIDEO", 1, ["video"]]) {
      const res = await createReq(sA, world.courseA.id, { title: "x", category });
      expect(res.status, JSON.stringify(category)).toBe(400);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe("invalid_request");
    }
    expect(await db.material.count({ where: { courseId: world.courseA.id } })).toBe(0);
    const m = await seedMaterial(world.courseA.id, { category: "video" });
    for (const category of [null, "", "audio", 1]) {
      expect((await patchReq(sA, world.courseA.id, m.id, { category, title: "바뀌면 안 됨" })).status, JSON.stringify(category)).toBe(400);
    }
    expect(await db.material.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ category: "video", title: "자료" });
  });

  it("삭제: 자료와 첨부 행이 사라진다", async () => {
    const m = await seedMaterial(world.courseA.id);
    await seedLinkFile(m.id);
    const res = await deleteReq(sA, world.courseA.id, m.id);
    expect(res.status).toBe(200);
    expect(await db.material.count()).toBe(0);
    expect(await db.materialFile.count()).toBe(0);
    expect((await detailReq(sA, world.courseA.id, m.id)).status).toBe(404);
    expect((await deleteReq(sA, world.courseA.id, m.id)).status).toBe(404);
  });

  it("입력 검사: 제목·본문·불리언·알 수 없는 키는 400, 본문 5만 자는 통과하고 5만 1자는 400", async () => {
    for (const body of [
      {},
      { category: "document", title: "" },
      { category: "document", title: "   " },
      { category: "document", title: "가".repeat(101) },
      { category: "document", title: "줄\n바꿈" },
      { category: "document", title: 5 },
      { category: "document", title: "ok", bodyMd: 5 },
      { category: "document", title: "ok", bodyMd: "가".repeat(50_001) },
      { category: "document", title: "ok", bodyMd: "NUL\u0000" },
      { category: "document", title: "ok", pinned: "yes" },
      { category: "document", title: "ok", published: 1 },
      { category: "document", title: "ok", extra: true },
    ]) {
      const res = await createReq(sA, world.courseA.id, body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect(await db.material.count()).toBe(0);
    expect((await createReq(sA, world.courseA.id, { category: "document", title: "가".repeat(100), bodyMd: "가".repeat(50_000) })).status).toBe(201);

    const m = await seedMaterial(world.courseA.id);
    for (const body of [{}, { extra: 1 }, { title: "" }, { bodyMd: "가".repeat(50_001) }, { published: "true" }]) {
      expect((await patchReq(sA, world.courseA.id, m.id, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
  });

  it("본문이 문항과 같은 비용 상한을 넘으면 400이고 저장하지 않는다 (만들기·수정 모두, code는 문항과 같다)", async () => {
    const m = await seedMaterial(world.courseA.id, { bodyMd: "원래 본문" });
    const cases: [string, string][] = [
      ["markdown_too_deep", `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}깊다`],
      ["markdown_table_too_large", "| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(MARKDOWN_LIMITS.maxTableCells / 2 + 1)],
      ["markdown_too_many_blocks", "> > 인용 글\n".repeat(MARKDOWN_LIMITS.maxContainerMarkers / 2 + 1)],
      ["markdown_too_many_blocks", "가\n".repeat(MARKDOWN_LIMITS.maxLines + 1)],
      ["markdown_too_many_blocks", "> a\r\r".repeat(10_000)], // `\r` 단독 줄바꿈도 줄로 센다(저장 때 \n으로 통일하므로 같은 입력이다)
      ["markdown_too_deep", `${"- ".repeat(40)}한 줄 중첩`],
      ["markdown_math_too_long", `$$${"x+".repeat(MARKDOWN_LIMITS.maxMathChars)}1$$`],
      ["markdown_math_macro", "$\\def\\a{x}\\a$"],
    ];
    for (const [code, bodyMd] of cases) {
      const created = await createReq(sA, world.courseA.id, { category: "document", title: "x", bodyMd });
      expect(created.status, code).toBe(400);
      const error = (await json<{ error: { code: string; message: string } }>(created)).error;
      expect(error.code).toBe(code);
      expect(error.message).toMatch(/^본문: /);
      expect((await patchReq(sA, world.courseA.id, m.id, { bodyMd })).status, code).toBe(400);
    }
    expect(await db.material.count()).toBe(1);
    expect((await db.material.findUniqueOrThrow({ where: { id: m.id } })).bodyMd).toBe("원래 본문");
    // 대조: 상한 안의 표·수식은 저장된다
    expect((await patchReq(sA, world.courseA.id, m.id, { bodyMd: "| a | b |\n| - | - |\n| 1 | $x^2$ |" })).status).toBe(200);
  });

  it("JSON이 아닌 본문은 415, 다른 사이트에서 온 요청은 403이다", async () => {
    expect((await createReq(sA, world.courseA.id, { category: "document", title: "x" }, { type: "text/plain" })).status).toBe(415);
    expect((await createReq(sA, world.courseA.id, { category: "document", title: "x" }, { origin: "https://evil.example" })).status).toBe(403);
    const m = await seedMaterial(world.courseA.id);
    expect((await call(materialDelete, "DELETE", `${base(world.courseA.id)}/${m.id}`, { as: sA, params: { courseId: world.courseA.id, materialId: m.id }, origin: "https://evil.example" })).status).toBe(403);
    expect(await db.material.count()).toBe(1);
  });

  it("형식이 틀린 자료 id는 404", async () => {
    expect((await detailReq(sA, world.courseA.id, "not-a-uuid")).status).toBe(404);
    expect((await patchReq(sA, world.courseA.id, "not-a-uuid", { title: "x" })).status).toBe(404);
    expect((await deleteReq(sA, world.courseA.id, "not-a-uuid")).status).toBe(404);
  });
});

describe("권한", () => {
  it("교사 B가 교사 A 강좌의 자료를 읽기·수정·삭제·첨부 변경하면 모두 403이고 DB가 바뀌지 않는다 (소유 교사 양성 대조 포함)", async () => {
    const m = await seedMaterial(world.courseA.id, { published: true });
    const file = await seedLinkFile(m.id);
    const courseId = world.courseA.id;
    const params = { courseId, materialId: m.id };
    const fileParams = { ...params, fileId: file.id };
    const dir = base(courseId);
    await expectOtherTeacherForbidden(
      [
        { name: "GET materials", handler: materialsGet, method: "GET", path: dir, params: { courseId } },
        { name: "POST materials", handler: materialsPost, method: "POST", path: dir, params: { courseId }, body: { category: "document", title: "x" } },
        { name: "GET material", handler: materialGet, method: "GET", path: `${dir}/${m.id}`, params },
        { name: "PATCH material", handler: materialPatch, method: "PATCH", path: `${dir}/${m.id}`, params, body: { title: "x" } },
        { name: "POST files(링크)", handler: attachPost, method: "POST", path: `${dir}/${m.id}/files`, params, body: { url: YT_URL } },
        { name: "PATCH files(순서)", handler: reorderPatch, method: "PATCH", path: `${dir}/${m.id}/files`, params, body: { order: [file.id] } },
        { name: "PATCH file(이름)", handler: fileRename, method: "PATCH", path: `${dir}/${m.id}/files/${file.id}`, params: fileParams, body: { title: "x" } },
        { name: "POST recheck", handler: recheckPost, method: "POST", path: `${dir}/${m.id}/files/${file.id}/recheck`, params: fileParams, empty: true },
        { name: "DELETE file", handler: fileDelete, method: "DELETE", path: `${dir}/${m.id}/files/${file.id}`, params: fileParams },
        { name: "DELETE material", handler: materialDelete, method: "DELETE", path: `${dir}/${m.id}`, params },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
  });

  it("파일 업로드 첨부도 교사 B는 403이다 (본문을 읽지 않고, 파일이 저장되지 않는다)", async () => {
    const m = await seedMaterial(world.courseA.id);
    const res = await uploadReq(sB, world.courseA.id, m.id, "a.pdf", fixture("sample.pdf"));
    expect(res.status).toBe(403);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    await noLeftovers();
    expect(await db.materialFile.count()).toBe(0);
  });

  it("무세션 401, 학생 세션 403, 임시 비밀번호 교체 전 교사 403", async () => {
    const m = await seedMaterial(world.courseA.id);
    const denied = async () => {
      for (const as of [undefined, stA, sA]) {
        const status = as === undefined ? 401 : 403;
        expect((await listReq(as, world.courseA.id)).status).toBe(status);
        expect((await createReq(as, world.courseA.id, { category: "document", title: "x" })).status).toBe(status);
        expect((await patchReq(as, world.courseA.id, m.id, { title: "x" })).status).toBe(status);
        expect((await deleteReq(as, world.courseA.id, m.id)).status).toBe(status);
        expect((await attachReq(as, world.courseA.id, m.id, { url: YT_URL })).status).toBe(status);
      }
    };
    // 무세션·학생은 그대로, sA는 교체 전 상태인 동안만 403이다(소유 교사인데도)
    await whilePasswordChangePending(world.teacherA.id, denied);
    expect(await db.material.count()).toBe(1);
  });

  it("내 다른 강좌의 자료 id를 이 강좌 경로에 넣으면 404이다 (강좌 조건이 서비스에서도 걸린다)", async () => {
    const other = await seedMaterial(courseA2.id, { title: "A2의 자료" });
    const blob = await seedBlob(world.teacherA.id);
    const file = await seedBlobFile(other.id, blob.id);
    const courseId = world.courseA.id;
    expect((await detailReq(sA, courseId, other.id)).status).toBe(404);
    expect((await patchReq(sA, courseId, other.id, { title: "x" })).status).toBe(404);
    expect((await deleteReq(sA, courseId, other.id)).status).toBe(404);
    expect((await attachReq(sA, courseId, other.id, { url: YT_URL })).status).toBe(404);
    expect((await uploadReq(sA, courseId, other.id, "a.pdf", fixture("sample.pdf"))).status).toBe(404);
    expect((await reorderReq(sA, courseId, other.id, [file.id])).status).toBe(404);
    expect((await renameReq(sA, courseId, other.id, file.id, "x")).status).toBe(404);
    expect((await removeReq(sA, courseId, other.id, file.id)).status).toBe(404);
    expect((await recheckReq(sA, courseId, other.id, file.id)).status).toBe(404);
    // A2 경로로는 그대로 읽힌다(대조)
    expect((await detailReq(sA, courseA2.id, other.id)).status).toBe(200);
    expect(await db.material.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ title: "A2의 자료" });
    expect(await db.materialFile.count()).toBe(1);
    expect(storedFiles().length).toBe(1); // 업로드는 본문을 받기 전에 404
  });

  it("교사 B가 자기 강좌 경로에 A의 자료 id를 넣어도 404이다 (자료는 강좌 소속)", async () => {
    const a = await seedMaterial(world.courseA.id);
    expect((await detailReq(sB, world.courseB.id, a.id)).status).toBe(404);
    expect((await patchReq(sB, world.courseB.id, a.id, { title: "x" })).status).toBe(404);
    expect((await deleteReq(sB, world.courseB.id, a.id)).status).toBe(404);
    expect(await db.material.count()).toBe(1);
  });
});

describe("학생: 공개된 자료만", () => {
  it("목록은 내 강좌의 공개 자료만, 고정 글이 먼저이고 미공개·타 강좌 자료는 없다", async () => {
    const t = (n: number) => new Date(`2026-10-0${n}T00:00:00Z`);
    const old = await seedMaterial(world.courseA.id, { title: "오래된 글", published: true, createdAt: t(1) });
    const pinned = await seedMaterial(world.courseA.id, { title: "고정 글", published: true, pinned: true, createdAt: t(2) });
    await seedMaterial(world.courseA.id, { title: "초안", published: false, pinned: true, createdAt: t(5) });
    const fresh = await seedMaterial(world.courseA.id, { title: "새 글", published: true, createdAt: t(3) });
    await seedMaterial(world.courseB.id, { title: "다른 강좌", published: true });
    await seedMaterial(courseA2.id, { title: "같은 교사의 다른 강좌", published: true });
    await seedLinkFile(pinned.id);
    const res = await studentList(stA, world.courseA.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { materials } = await json<{ materials: StudentMaterialSummary[] }>(res);
    expect(materials.map((m) => m.title)).toEqual(["고정 글", "새 글", "오래된 글"]);
    expect(materials.map((m) => m.id)).toEqual([pinned.id, fresh.id, old.id]);
    expect(materials[0]).toMatchObject({ pinned: true, fileCount: 1 });
    expect(materials[0]).not.toHaveProperty("published");
    expect(materials[0]).not.toHaveProperty("bodyMd");
  });

  it("홈의 새 글: 내 강좌의 공개 글 가운데 since 뒤에 올리거나 고친 것을 최신순 5개까지만 준다(이슈 339)", async () => {
    const since = new Date("2026-10-08T00:00:00Z");
    const at = (day: number) => new Date(Date.UTC(2026, 9, day));
    const put = (title: string, updatedAt: Date, extra: { published?: boolean; pinned?: boolean; courseId?: string } = {}) =>
      db.material.create({ data: { courseId: extra.courseId ?? world.courseA.id, category: "document", title, published: extra.published ?? true, pinned: extra.pinned ?? false, createdAt: at(1), updatedAt } });
    await put("고정된 옛 글", at(7), { pinned: true });
    await put("비공개 새 글", at(20), { published: false });
    await put("다른 강좌의 새 글", at(20), { courseId: world.courseB.id });
    await put("경계", since);
    for (const day of [9, 13, 10, 12, 11]) await put(`글 ${day}`, at(day));

    const recent = await listRecentMaterials(world.courseA.id, since);
    expect(recent.map((m) => m.title)).toEqual(["글 13", "글 12", "글 11", "글 10", "글 9"]);
    expect(recent[0]).toMatchObject({ category: "document", updatedAt: at(13).toISOString() });
    expect((await listRecentMaterials(world.courseA.id, at(12))).map((m) => m.title)).toEqual(["글 13", "글 12"]);
    expect((await listRecentMaterials(world.courseA.id, at(21)))).toEqual([]);
  });

  it("공개 자료 한 건: 본문과 첨부 정보(링크는 임베드 정보, 구글 문서 검사 결과는 없음)", async () => {
    const m = await seedMaterial(world.courseA.id, { published: true, bodyMd: "안내 글" });
    const blob = await seedBlob(world.teacherA.id, "수업.pdf");
    await seedBlobFile(m.id, blob.id, "pdf", "수업 자료");
    await seedLinkFile(m.id, { sort: 1, linkPublic: false });
    await seedLinkFile(m.id, { kind: "video_link", externalUrl: YT_WATCH, sort: 2 });
    const res = await studentDetail(stA, world.courseA.id, m.id);
    expect(res.status).toBe(200);
    const detail = (await json<{ material: StudentMaterialDetail }>(res)).material;
    expect(detail).toMatchObject({ id: m.id, bodyHtml: "<p>안내 글</p>", pinned: false });
    expect(Object.keys(detail).sort()).toEqual(["bodyHtml", "category", "createdAt", "files", "id", "pinned", "title", "updatedAt"]); // 원문·공개 여부·복사 원본은 학생 응답에 없다
    expect(detail.files.map((f) => f.kind)).toEqual(["pdf", "gdoc_link", "video_link"]);
    expect(detail.files[0].blob).toMatchObject({ name: "수업.pdf", status: "none", preview: false });
    expect(detail.files[2].link).toEqual({
      url: YT_WATCH,
      provider: "youtube",
      embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&enablejsapi=1&playsinline=1",
      openUrl: YT_WATCH,
    });
    for (const file of detail.files) expect(file).not.toHaveProperty("linkPublic");
  });

  it("본문은 서버가 렌더·정화한 HTML만 준다: 원시 HTML·스크립트·모든 그림·위험한 링크는 없다 (교사의 한 건 조회는 원문 그대로)", async () => {
    const source = [
      "## 안내",
      "**굵게** 수식 $x^2$",
      "<script>alert(1)</script>",
      `![blob](blob:${crypto.randomUUID()})`,
      "![외부](https://evil.example/pixel.png)",
      "![데이터](data:image/png;base64,AAAA)",
      "[위험](javascript:alert(1)) [정상](https://example.com/a)",
    ].join("\n\n");
    const m = await seedMaterial(world.courseA.id, { published: true, bodyMd: source });
    const { material: detail } = await json<{ material: StudentMaterialDetail }>(await studentDetail(stA, world.courseA.id, m.id));
    expect(detail).not.toHaveProperty("bodyMd");
    expect(detail.bodyHtml).toContain("<h2>안내</h2>");
    expect(detail.bodyHtml).toContain("<strong>굵게</strong>");
    expect(detail.bodyHtml).toContain('class="katex"');
    expect(detail.bodyHtml).toContain('<a href="https://example.com/a" rel="noopener noreferrer" target="_blank">정상</a>');
    expect(detail.bodyHtml).not.toMatch(/<script|<img|javascript:|evil\.example|data:image|blob:/i);
    expect((await material(await detailReq(sA, world.courseA.id, m.id))).bodyMd).toBe(source);
  });

  it("저장 경로를 거치지 않아 비용 상한을 넘는 본문은 렌더하지 않고 원문을 이스케이프해 준다 (응답은 정상)", async () => {
    const deep = `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}<b>깊다</b>`;
    const m = await seedMaterial(world.courseA.id, { published: true, bodyMd: deep });
    const res = await studentDetail(stA, world.courseA.id, m.id);
    expect(res.status).toBe(200);
    const html = (await json<{ material: StudentMaterialDetail }>(res)).material.bodyHtml;
    expect(html.startsWith("<pre><code>")).toBe(true);
    expect(html).not.toMatch(/<b>|<blockquote/);
  });

  it("미공개 자료는 403이고 그 첨부 파일도 받을 수 없다 (공개로 바꾸면 둘 다 열린다)", async () => {
    const m = await seedMaterial(world.courseA.id, { published: false });
    const blob = await seedBlob(world.teacherA.id);
    const file = await seedBlobFile(m.id, blob.id);
    const res = await studentDetail(stA, world.courseA.id, m.id);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("forbidden");
    expect((await studentFile(stA, world.courseA.id, file.id)).status).toBe(403);
    await db.material.update({ where: { id: m.id }, data: { published: true } });
    expect((await studentDetail(stA, world.courseA.id, m.id)).status).toBe(200);
    expect((await studentFile(stA, world.courseA.id, file.id)).status).toBe(200);
  });

  it("타 강좌: 다른 강좌 URL은 가드가 403, 내 강좌 URL에 남의 강좌 자료 id를 넣어도 403 (없는 id·형식 오류와 같은 응답)", async () => {
    const own = await seedMaterial(world.courseA.id, { published: true });
    const foreign = await seedMaterial(world.courseB.id, { published: true });
    expect((await studentList(stB, world.courseA.id)).status).toBe(403);
    expect((await studentDetail(stB, world.courseA.id, own.id)).status).toBe(403);
    expect((await studentList(stA, world.courseB.id)).status).toBe(403);
    expect((await studentDetail(stA, world.courseB.id, foreign.id)).status).toBe(403);
    const bodies: unknown[] = [];
    for (const id of [foreign.id, crypto.randomUUID(), "not-a-uuid"]) {
      const res = await studentDetail(stA, world.courseA.id, id);
      expect(res.status, id).toBe(403);
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });

  it("무세션 401, 교사 세션 403 (학생 경로)", async () => {
    const m = await seedMaterial(world.courseA.id, { published: true });
    expect((await studentList(undefined, world.courseA.id)).status).toBe(401);
    expect((await studentDetail(undefined, world.courseA.id, m.id)).status).toBe(401);
    expect((await studentList(sA, world.courseA.id)).status).toBe(403);
    expect((await studentDetail(sA, world.courseA.id, m.id)).status).toBe(403);
  });

  it("비활성 학생은 403", async () => {
    const m = await seedMaterial(world.courseA.id, { published: true });
    const inactive = (await createSession({ studentId: world.inactiveA.id })).token;
    expect((await studentList(inactive, world.courseA.id)).status).toBe(403);
    expect((await studentDetail(inactive, world.courseA.id, m.id)).status).toBe(403);
  });
});

describe("링크 첨부", () => {
  it("구글 문서: 고정 주소로 HEAD 한 번(redirect manual), 200이면 공개(true)로 저장하고 정규화한 /preview 주소를 저장한다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const res = await attachReq(sA, world.courseA.id, m.id, { url: GDOC_URL });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    const file = await fileOf(res);
    expect(file).toMatchObject({ kind: "gdoc_link", title: "구글 문서", sort: 0, blob: null, linkPublic: true, link: { provider: "gdoc", embedUrl: GDOC_PREVIEW } });
    expect(await db.materialFile.findUniqueOrThrow({ where: { id: file.id } })).toMatchObject({ externalUrl: GDOC_PREVIEW, blobId: null, linkPublic: true });
    expect(headFetch).toHaveBeenCalledTimes(1);
    const [url, init] = headFetch.mock.calls[0];
    expect(url).toBe(GDOC_PREVIEW);
    expect(init).toMatchObject({ method: "HEAD", redirect: "manual" });
  });

  it.each([
    ["로그인 화면으로 리다이렉트(302)", () => new Response(null, { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin" } }), false],
    ["403", () => new Response(null, { status: 403 }), false],
    ["404", () => new Response(null, { status: 404 }), false],
    ["서버 오류(503)", () => new Response(null, { status: 503 }), null],
  ])("구글 문서 검사 결과가 %s이면 linkPublic=%s로 저장하고 첨부는 만든다", async (_label, respond, expected) => {
    headFetch.mockImplementation(async () => respond());
    const m = await seedMaterial(world.courseA.id);
    const res = await attachReq(sA, world.courseA.id, m.id, { url: GDOC_URL, title: "교재" });
    expect(res.status).toBe(201);
    expect(await fileOf(res)).toMatchObject({ title: "교재", linkPublic: expected });
    expect(await db.materialFile.count()).toBe(1);
  });

  it("네트워크 오류·시간 초과면 linkPublic=null로 저장한다 (저장은 허용)", async () => {
    headFetch.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const m = await seedMaterial(world.courseA.id);
    const res = await attachReq(sA, world.courseA.id, m.id, { url: `https://docs.google.com/spreadsheets/d/${DOC_ID}/edit` });
    expect(res.status).toBe(201);
    expect(await fileOf(res)).toMatchObject({ kind: "gdoc_link", title: "구글 시트", linkPublic: null });
  });

  it("유튜브·Vimeo: 정규화한 주소를 저장하고 서버는 어떤 외부 요청도 보내지 않는다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const youtube = await fileOf(await attachReq(sA, world.courseA.id, m.id, { url: YT_URL }));
    expect(youtube).toMatchObject({ kind: "video_link", title: "영상 (유튜브)", linkPublic: null, sort: 0 });
    expect(await db.materialFile.findUniqueOrThrow({ where: { id: youtube.id } })).toMatchObject({ externalUrl: YT_WATCH, blobId: null, linkPublic: null });
    const vimeo = await fileOf(await attachReq(sA, world.courseA.id, m.id, { url: "https://player.vimeo.com/video/123456789?h=abcdef1234" }));
    // 일부 공개 영상: 해시를 함께 저장하고 임베드 주소는 서버가 다시 만든다
    expect(vimeo).toMatchObject({
      kind: "video_link",
      sort: 1,
      link: { provider: "vimeo", embedUrl: "https://player.vimeo.com/video/123456789?h=abcdef1234&dnt=1", url: "https://vimeo.com/123456789/abcdef1234" },
    });
    expect((await attachReq(sA, world.courseA.id, m.id, { url: "https://player.vimeo.com/video/123456789?h=abc" })).status).toBe(400); // 형식이 틀린 해시
    expect(headFetch).not.toHaveBeenCalled();
  });

  it("지원하지 않는 주소는 400과 안내 문구이고, 아무것도 저장하거나 요청하지 않는다", async () => {
    const m = await seedMaterial(world.courseA.id);
    for (const url of ["https://example.com/a.mp4", "javascript:alert(1)", "http://169.254.169.254/", `https://docs.google.com.evil.example/document/d/${DOC_ID}/edit`, "https://docs.google.com/document/d/short/edit", ""]) {
      const res = await attachReq(sA, world.courseA.id, m.id, { url });
      expect(res.status, url).toBe(400);
      const error = (await json<{ error: { code: string; message: string } }>(res)).error;
      expect(error.code).toBe("unsupported_link");
      expect(error.message).toMatch(/구글 문서.*유튜브.*Vimeo/);
    }
    expect(await db.materialFile.count()).toBe(0);
    expect(headFetch).not.toHaveBeenCalled();
  });

  it("본문 모양 오류: url과 blobId를 함께·둘 다 안 보내거나 알 수 없는 키는 400", async () => {
    const m = await seedMaterial(world.courseA.id);
    for (const body of [{}, { title: "x" }, { url: YT_URL, blobId: crypto.randomUUID() }, { url: 5 }, { url: YT_URL, extra: 1 }, { url: YT_URL, title: "" }, { blobId: "x" }]) {
      expect((await attachReq(sA, world.courseA.id, m.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(attachPost, "POST", `${base(world.courseA.id)}/${m.id}/files`, { as: sA, params: { courseId: world.courseA.id, materialId: m.id }, body: { url: YT_URL }, origin: "https://evil.example" })).status).toBe(403);
    expect(await db.materialFile.count()).toBe(0);
  });

  it("다시 확인: 검사 결과로 linkPublic을 바꾼다 (비공개 → 공개)", async () => {
    const m = await seedMaterial(world.courseA.id);
    const file = await seedLinkFile(m.id, { linkPublic: false });
    const res = await recheckReq(sA, world.courseA.id, m.id, file.id);
    expect(res.status).toBe(200);
    expect(await fileOf(res)).toMatchObject({ id: file.id, linkPublic: true });
    expect(headFetch).toHaveBeenCalledTimes(1);
    headFetch.mockImplementation(async () => new Response(null, { status: 302 }));
    expect(await fileOf(await recheckReq(sA, world.courseA.id, m.id, file.id))).toMatchObject({ linkPublic: false });
  });

  it("다시 확인: 구글 문서가 아닌 첨부는 400, 없는 첨부는 404", async () => {
    const m = await seedMaterial(world.courseA.id);
    const video = await seedLinkFile(m.id, { kind: "video_link", externalUrl: YT_WATCH });
    const blob = await seedBlob(world.teacherA.id);
    const pdf = await seedBlobFile(m.id, blob.id);
    expect((await recheckReq(sA, world.courseA.id, m.id, video.id)).status).toBe(400);
    expect((await recheckReq(sA, world.courseA.id, m.id, pdf.id)).status).toBe(400);
    expect((await recheckReq(sA, world.courseA.id, m.id, crypto.randomUUID())).status).toBe(404);
    expect(headFetch).not.toHaveBeenCalled();
  });

  it("교사별 분당 한도: 다시 확인은 한도를 넘으면 429(Retry-After), 링크 저장은 검사만 건너뛰고(null) 저장한다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const file = await seedLinkFile(m.id, { linkPublic: null });
    for (let i = 0; i < GDOC_CHECK_RULE.max; i++) expect((await recheckReq(sA, world.courseA.id, m.id, file.id)).status, `${i + 1}번째`).toBe(200);
    expect(headFetch).toHaveBeenCalledTimes(GDOC_CHECK_RULE.max);
    const limited = await recheckReq(sA, world.courseA.id, m.id, file.id);
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("too_many_checks");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    const saved = await attachReq(sA, world.courseA.id, m.id, { url: GDOC_URL });
    expect(saved.status).toBe(201);
    expect(await fileOf(saved)).toMatchObject({ linkPublic: null });
    expect(headFetch).toHaveBeenCalledTimes(GDOC_CHECK_RULE.max); // 한도를 넘은 뒤에는 요청을 보내지 않는다
    // 한도는 교사별이다: 교사 B는 영향이 없다
    const mB = await seedMaterial(world.courseB.id);
    expect((await attachReq(sB, world.courseB.id, mB.id, { url: GDOC_URL })).status).toBe(201);
    expect(headFetch).toHaveBeenCalledTimes(GDOC_CHECK_RULE.max + 1);
  });
});

describe("파일 첨부", () => {
  it("업로드 첨부: 한 요청으로 저장하고 붙인다 (서버가 판정한 종류, 이름이 첨부 제목, 순서는 이어서)", async () => {
    const m = await seedMaterial(world.courseA.id);
    const bytes = fixture("sample.pdf");
    const res = await uploadReq(sA, world.courseA.id, m.id, "1단원 학습지.pdf", bytes);
    expect(res.status).toBe(201);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    const first = await fileOf(res);
    expect(first).toMatchObject({ kind: "pdf", title: "1단원 학습지.pdf", sort: 0, link: null, linkPublic: null });
    expect(first.blob).toEqual({ name: "1단원 학습지.pdf", size: bytes.length, mime: "application/pdf", status: "none", preview: false });
    const row = await db.materialFile.findUniqueOrThrow({ where: { id: first.id }, include: { blob: true } });
    expect(row.blob).toMatchObject({ createdByTeacherId: world.teacherA.id });
    expect(readFileSync(pathForKey(row.blob!.storageKey)).equals(bytes)).toBe(true);

    const docx = await fileOf(await uploadReq(sA, world.courseA.id, m.id, "sample.docx", fixture("sample.docx")));
    expect(docx).toMatchObject({ kind: "docx", sort: 1, blob: { status: "queued", preview: false } }); // 변환 대기
    const docxBlob = await db.materialFile.findUniqueOrThrow({ where: { id: docx.id }, select: { blobId: true } });
    expect(vi.mocked(enqueueConvert).mock.calls).toEqual([[docxBlob.blobId]]); // 업로드가 변환 큐에 등록한다(storeUpload, #48). pdf는 등록하지 않는다
    const hwp = await fileOf(await uploadReq(sA, world.courseA.id, m.id, "sample.hwpx", fixture("sample.hwpx")));
    expect(hwp).toMatchObject({ kind: "hwp", sort: 2 });
    expect(await fileOf(await uploadReq(sA, world.courseA.id, m.id, "sample.xlsx", fixture("sample.xlsx")))).toMatchObject({ kind: "xlsx", sort: 3 });
  });

  it("변환이 끝난 docx는 preview=true로 보인다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const blob = await seedBlob(world.teacherA.id, "a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    await db.fileBlob.update({ where: { id: blob.id }, data: { status: "ready", previewKey: newStorageKey() } });
    await seedBlobFile(m.id, blob.id, "docx");
    const detail = await material(await detailReq(sA, world.courseA.id, m.id));
    expect(detail.files[0].blob).toMatchObject({ status: "ready", preview: true });
  });

  it("자료에는 그림을 올릴 수 없다 (본문을 받기 전 415), 허용 밖 형식·위장·빈 파일도 거절하고 아무것도 남지 않는다", async () => {
    const m = await seedMaterial(world.courseA.id);
    for (const [name, bytes, status] of [
      ["a.png", fixture("sample.png"), 415],
      ["a.jpg", fixture("sample.jpg"), 415],
      ["a.webp", fixture("sample.webp"), 415],
      ["a.svg", Buffer.from("<svg/>"), 415],
      ["run.exe", Buffer.from("MZ"), 415],
      ["html-as.pdf", fixture("html-as.pdf"), 415],
      ["empty.pdf", fixture("empty.pdf"), 400],
    ] as const) {
      const res = await uploadReq(sA, world.courseA.id, m.id, name, bytes);
      expect(res.status, name).toBe(status);
      expect(res.headers.get("content-security-policy"), name).toBe(API_CSP);
    }
    expect((await uploadReq(sA, world.courseA.id, m.id, null, fixture("sample.pdf"))).status).toBe(400);
    await noLeftovers();
    expect(await db.materialFile.count()).toBe(0);
  });

  it("첨부는 자료 하나에 20개까지: 이미 20개면 본문을 받기 전에 409이다 (저장도 변환 큐 등록도 하지 않는다)", async () => {
    const m = await seedMaterial(world.courseA.id);
    for (let i = 0; i < MAX_FILES_PER_MATERIAL; i++) await seedLinkFile(m.id, { kind: "video_link", externalUrl: YT_WATCH, sort: i });
    const res = await uploadReq(sA, world.courseA.id, m.id, "a.docx", fixture("sample.docx"));
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("too_many_files");
    await noLeftovers();
    expect(enqueueConvert).not.toHaveBeenCalled(); // 사전 확인에서 걸렸다: storeUpload까지 가지 않았다
    expect((await attachReq(sA, world.courseA.id, m.id, { url: YT_URL })).status).toBe(409);
    expect(headFetch).not.toHaveBeenCalled();
    expect(await db.materialFile.count()).toBe(MAX_FILES_PER_MATERIAL);
  });

  it("19개일 때 두 요청이 동시에 오면 하나만 붙고 하나는 409이다 (사전 확인을 둘 다 통과해도 자료 행 잠금 안의 판정이 막는다)", async () => {
    const m = await seedMaterial(world.courseA.id);
    for (let i = 0; i < MAX_FILES_PER_MATERIAL - 1; i++) await seedLinkFile(m.id, { kind: "video_link", externalUrl: YT_WATCH, sort: i });
    const links = await Promise.all([attachReq(sA, world.courseA.id, m.id, { url: YT_URL }), attachReq(sA, world.courseA.id, m.id, { url: "https://youtu.be/aaaaaaaaaaa" })]);
    expect(links.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.materialFile.count()).toBe(MAX_FILES_PER_MATERIAL);

    // 업로드 둘: 진 쪽이 방금 저장한 파일은 정리되고 이긴 쪽의 파일만 남는다
    const m2 = await seedMaterial(world.courseA.id);
    for (let i = 0; i < MAX_FILES_PER_MATERIAL - 1; i++) await seedLinkFile(m2.id, { kind: "video_link", externalUrl: YT_WATCH, sort: i });
    const uploads = await Promise.all([
      uploadReq(sA, world.courseA.id, m2.id, "a.pdf", fixture("sample.pdf")),
      uploadReq(sA, world.courseA.id, m2.id, "b.pdf", fixture("sample.pdf")),
    ]);
    expect(uploads.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.materialFile.count({ where: { materialId: m2.id } })).toBe(MAX_FILES_PER_MATERIAL);
    expect(await db.fileBlob.count()).toBe(1);
    expect(storedFiles()).toHaveLength(1);
  });

  it("다른 사이트에서 온 업로드는 403이다", async () => {
    const m = await seedMaterial(world.courseA.id);
    expect((await uploadReq(sA, world.courseA.id, m.id, "a.pdf", fixture("sample.pdf"), { origin: "https://evil.example" })).status).toBe(403);
    await noLeftovers();
  });

  it("범용 업로드로 올린 내 blob(blobId)을 붙일 수 있다: 종류는 서버가 정하고 제목은 직접 정할 수 있다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const { blob } = await json<{ blob: { id: string } }>(await genericUpload(sA, world.courseA.id, "교재.hwp", fixture("sample.hwp")));
    const res = await attachReq(sA, world.courseA.id, m.id, { blobId: blob.id });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    expect(await fileOf(res)).toMatchObject({ kind: "hwp", title: "교재.hwp", blob: { name: "교재.hwp" } });
    const second = await attachReq(sA, world.courseA.id, m.id, { blobId: blob.id, title: "같은 파일 한 번 더" });
    expect(await fileOf(second)).toMatchObject({ title: "같은 파일 한 번 더", sort: 1 });
    expect(await db.materialFile.count({ where: { blobId: blob.id } })).toBe(2); // 참조 행이 늘어난 것이 곧 참조 수다
  });

  it("남이 올린 blob·없는 blob·그림 blob·형식 오류는 400이다 (남의 파일은 library-copy로만 가져온다)", async () => {
    const m = await seedMaterial(world.courseA.id);
    const { blob: bBlob } = await json<{ blob: { id: string } }>(await genericUpload(sB, world.courseB.id, "b.pdf", fixture("sample.pdf")));
    const { blob: image } = await json<{ blob: { id: string } }>(await genericUpload(sA, world.courseA.id, "a.png", fixture("sample.png")));
    // 남의 blob이 이미 어느 자료에 참조 중이어도(라이브러리 읽기 대상) 내 자료에는 붙일 수 없다
    const bMaterial = await seedMaterial(world.courseB.id);
    await seedBlobFile(bMaterial.id, bBlob.id);
    for (const blobId of [bBlob.id, crypto.randomUUID(), image.id]) {
      const res = await attachReq(sA, world.courseA.id, m.id, { blobId });
      expect(res.status, blobId).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect(await db.materialFile.count({ where: { materialId: m.id } })).toBe(0);
  });
});

describe("삭제와 참조: 해제 절차는 releaseBlob 한 곳", () => {
  it("자료를 지우면 마지막 참조였던 파일은 행도 디스크 파일도 사라진다 (audit에 남는다)", async () => {
    const m = await seedMaterial(world.courseA.id);
    await uploadReq(sA, world.courseA.id, m.id, "a.pdf", fixture("sample.pdf"));
    await uploadReq(sA, world.courseA.id, m.id, "b.docx", fixture("sample.docx"));
    expect(storedFiles()).toHaveLength(2);
    expect((await deleteReq(sA, world.courseA.id, m.id)).status).toBe(200);
    await noLeftovers();
    expect(await db.materialFile.count()).toBe(0);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "material.delete" } });
    expect(audit).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: world.courseA.id, target: m.id, meta: { files: 2 } });
  });

  it("다른 자료가 같은 파일을 참조하면 파일은 남고, 마지막 참조를 지울 때 사라진다", async () => {
    const m1 = await seedMaterial(world.courseA.id);
    const m2 = await seedMaterial(courseA2.id);
    const blob = await seedBlob(world.teacherA.id);
    await seedBlobFile(m1.id, blob.id);
    const f2 = await seedBlobFile(m2.id, blob.id);
    expect((await deleteReq(sA, world.courseA.id, m1.id)).status).toBe(200);
    expect(await db.fileBlob.count()).toBe(1);
    expect(storedFiles()).toHaveLength(1);
    expect((await removeReq(sA, courseA2.id, m2.id, f2.id)).status).toBe(200); // 첨부 삭제도 같은 절차
    await noLeftovers();
    expect(await db.material.count({ where: { id: m2.id } })).toBe(1); // 자료는 남는다
  });

  it("문항 그림이 참조 중인 blob은 자료 첨부를 지워도 남는다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const blob = await seedBlob(world.teacherA.id, "fig.png", "image/png");
    const file = await seedBlobFile(m.id, blob.id);
    const unit = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1", section: "1", title: "소단원" } });
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: `![](blob:${blob.id})` } });
    await db.problemImage.create({ data: { problemId: problem.id, blobId: blob.id, field: "body" } });
    expect((await removeReq(sA, world.courseA.id, m.id, file.id)).status).toBe(200);
    expect(await db.fileBlob.count()).toBe(1);
    expect(storedFiles()).toHaveLength(1);
  });

  it("첨부 삭제: 없는 첨부·다른 자료의 첨부는 404", async () => {
    const m1 = await seedMaterial(world.courseA.id);
    const m2 = await seedMaterial(world.courseA.id);
    const file = await seedLinkFile(m2.id);
    expect((await removeReq(sA, world.courseA.id, m1.id, file.id)).status).toBe(404);
    expect((await removeReq(sA, world.courseA.id, m1.id, crypto.randomUUID())).status).toBe(404);
    expect((await removeReq(sA, world.courseA.id, m2.id, file.id)).status).toBe(200);
  });
});

describe("첨부 이름·순서", () => {
  it("이름 바꾸기", async () => {
    const m = await seedMaterial(world.courseA.id);
    const file = await seedLinkFile(m.id);
    const res = await renameReq(sA, world.courseA.id, m.id, file.id, "  교재 본문  ");
    expect(res.status).toBe(200);
    expect(await fileOf(res)).toMatchObject({ id: file.id, title: "교재 본문" });
    for (const body of [{}, { title: "" }, { title: "x", extra: 1 }, { title: "가".repeat(201) }]) {
      expect((await call(fileRename, "PATCH", `${base(world.courseA.id)}/${m.id}/files/${file.id}`, { as: sA, params: { courseId: world.courseA.id, materialId: m.id, fileId: file.id }, body })).status).toBe(400);
    }
    expect((await renameReq(sA, world.courseA.id, m.id, crypto.randomUUID(), "x")).status).toBe(404);
  });

  it("순서 바꾸기: 첨부 전부를 한 번씩 담아야 하고, 결과대로 정렬된다", async () => {
    const m = await seedMaterial(world.courseA.id);
    const a = await seedLinkFile(m.id, { sort: 0 });
    const b = await seedLinkFile(m.id, { sort: 1 });
    const c = await seedLinkFile(m.id, { sort: 2 });
    const other = await seedLinkFile((await seedMaterial(world.courseA.id)).id);
    const res = await reorderReq(sA, world.courseA.id, m.id, [c.id, a.id, b.id]);
    expect(res.status).toBe(200);
    expect((await json<{ files: FileView[] }>(res)).files.map((f) => [f.id, f.sort])).toEqual([[c.id, 0], [a.id, 1], [b.id, 2]]);
    expect((await material(await detailReq(sA, world.courseA.id, m.id))).files.map((f) => f.id)).toEqual([c.id, a.id, b.id]);
    for (const order of [[a.id], [a.id, b.id, c.id, c.id], [a.id, b.id, other.id], [a.id, b.id, c.id, other.id], []]) {
      expect((await reorderReq(sA, world.courseA.id, m.id, order)).status, JSON.stringify(order.length)).toBe(400);
    }
    expect((await call(reorderPatch, "PATCH", `${base(world.courseA.id)}/${m.id}/files`, { as: sA, params: { courseId: world.courseA.id, materialId: m.id }, body: { order: ["x"] } })).status).toBe(400);
    expect((await material(await detailReq(sA, world.courseA.id, m.id))).files.map((f) => f.id)).toEqual([c.id, a.id, b.id]); // 거절된 요청은 순서를 바꾸지 않는다
  });
});

describe("읽기 전용 학년도: 쓰기는 409, 읽기는 된다", () => {
  it("모든 쓰기가 409(read_only)이고 DB·디스크가 바뀌지 않는다", async () => {
    const m = await seedMaterial(courseRO.id, { published: true });
    const blob = await seedBlob(world.teacherA.id);
    const pdf = await seedBlobFile(m.id, blob.id);
    const link = await seedLinkFile(m.id, { sort: 1 });
    const { blob: own } = await json<{ blob: { id: string } }>(await genericUpload(sA, world.courseA.id, "own.pdf", fixture("sample.pdf")));
    const before = await dbSnapshot();
    const files = storedFiles().sort();
    const id = courseRO.id;
    const writes: [string, Response][] = [
      ["자료 만들기", await createReq(sA, id, { category: "document", title: "x" })],
      ["자료 수정", await patchReq(sA, id, m.id, { published: false })],
      ["자료 삭제", await deleteReq(sA, id, m.id)],
      ["링크 첨부", await attachReq(sA, id, m.id, { url: YT_URL })],
      ["구글 문서 첨부", await attachReq(sA, id, m.id, { url: GDOC_URL })],
      ["blob 첨부", await attachReq(sA, id, m.id, { blobId: own.id })],
      ["업로드 첨부", await uploadReq(sA, id, m.id, "a.pdf", fixture("sample.pdf"))],
      ["순서", await reorderReq(sA, id, m.id, [link.id, pdf.id])],
      ["이름", await renameReq(sA, id, m.id, link.id, "x")],
      ["첨부 삭제", await removeReq(sA, id, m.id, pdf.id)],
      ["다시 확인", await recheckReq(sA, id, m.id, link.id)],
    ];
    for (const [name, res] of writes) {
      expect(res.status, name).toBe(409);
      expect(await errorCode(res), name).toBe("read_only");
    }
    expect(await dbSnapshot()).toBe(before);
    expect(storedFiles().sort()).toEqual(files);
    expect(headFetch).not.toHaveBeenCalled();
  });

  it("읽기는 된다 (교사 목록·한 건, 학생 목록)", async () => {
    const m = await seedMaterial(courseRO.id, { published: true });
    expect((await listReq(sA, courseRO.id)).status).toBe(200);
    expect((await detailReq(sA, courseRO.id, m.id)).status).toBe(200);
    const roStudent = await db.student.create({ data: { courseId: courseRO.id, number: 1, name: "읽기전용", codeHash: `ro-${crypto.randomUUID()}`, codeIssuedAt: new Date() } });
    const session = (await createSession({ studentId: roStudent.id })).token;
    const { materials } = await json<{ materials: StudentMaterialSummary[] }>(await studentList(session, courseRO.id));
    expect(materials.map((x) => x.id)).toEqual([m.id]);
  });
});

describe("audit", () => {
  it("성공한 쓰기는 audit에 남고, meta에는 id·종류·개수만 있다 (제목·파일 이름·주소 없음)", async () => {
    const created = await material(await createReq(sA, world.courseA.id, { category: "document", title: "비밀 제목 가나다" }));
    await patchReq(sA, world.courseA.id, created.id, { published: true, bodyMd: "본문" });
    const link = await fileOf(await attachReq(sA, world.courseA.id, created.id, { url: GDOC_URL }));
    await uploadReq(sA, world.courseA.id, created.id, "개인정보 학습지.pdf", fixture("sample.pdf"));
    await recheckReq(sA, world.courseA.id, created.id, link.id);
    await renameReq(sA, world.courseA.id, created.id, link.id, "새 이름");
    await reorderReq(sA, world.courseA.id, created.id, [(await material(await detailReq(sA, world.courseA.id, created.id))).files[1].id, link.id]);
    await removeReq(sA, world.courseA.id, created.id, link.id);
    await deleteReq(sA, world.courseA.id, created.id);
    const rows = await db.auditLog.findMany({ where: { action: { startsWith: "material." } } });
    // createdAt은 밀리초라 같은 값이 나올 수 있어 순서는 보지 않고 종류별 건수만 본다.
    expect(rows.map((r) => r.action).sort()).toEqual(
      ["material.create", "material.update", "material.file_add", "material.file_add", "material.link_check", "material.file_update", "material.file_reorder", "material.file_remove", "material.delete"].sort(),
    );
    for (const row of rows) {
      expect(row).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: world.courseA.id, target: created.id });
      expect(JSON.stringify(row)).not.toMatch(/비밀 제목|개인정보|새 이름|docs\.google|youtu/);
    }
    expect(rows.find((r) => r.action === "material.update")?.meta).toEqual({ fields: ["bodyMd", "published"] });
  });

  it("거절된 요청(권한·검증)은 audit을 남기지 않는다", async () => {
    await createReq(sB, world.courseA.id, { category: "document", title: "x" });
    await createReq(sA, world.courseA.id, {});
    expect(await db.auditLog.count({ where: { action: { startsWith: "material." } } })).toBe(0);
  });
});
