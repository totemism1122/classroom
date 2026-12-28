import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as libraryCopyPost } from "@/app/api/admin/courses/[courseId]/library-copy/route";
import { DELETE as materialDelete, PATCH as materialPatch } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/route";
import { POST as attachPost } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/files/route";
import { POST as materialsPost } from "@/app/api/admin/courses/[courseId]/materials/route";
import { POST as problemImagePost } from "@/app/api/admin/courses/[courseId]/problem-images/route";
import { DELETE as unitDelete, PATCH as unitPatch } from "@/app/api/admin/courses/[courseId]/units/[unitId]/route";
import { DELETE as problemDelete, PATCH as problemPatch } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/[problemId]/route";
import { POST as problemsPost } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/route";
import { GET as adminFileGet } from "@/app/api/admin/files/[fileId]/route";
import { GET as libraryGet } from "@/app/api/admin/library/route";
import { GET as libraryMaterialGet } from "@/app/api/admin/library/materials/[id]/route";
import { GET as libraryUnitGet } from "@/app/api/admin/library/units/[id]/route";
import { GET as studentImageGet } from "@/app/api/courses/[courseId]/problems/[problemId]/images/[blobId]/route";
import { GET as studentProblemsGet } from "@/app/api/courses/[courseId]/units/[unitId]/problems/route";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { releaseBlob } from "@/modules/files/refs";
import { pathForKey } from "@/modules/files/storage";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeWorld, whilePasswordChangePending, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden, type IsolationRoute } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 공유 라이브러리(이슈 #55, ADR 0014·0018): 교사가 서로의 자료·소단원·문항을 읽고 내 강좌로 복사한다. 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/files/convert-queue", () => ({ enqueueConvert: vi.fn(async () => undefined) }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const body = (res: Response) => json<Json>(res);

let world: World;
let courseA: string;
let courseB: string;
let courseB2: string; // 교사 B의 두 번째 강좌
let courseRO: string; // 교사 B의 읽기 전용 학년도 강좌
let filesDir: string;
let sA: string;
let sB: string;
let stA: string;
let stB: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-library-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
  courseB = world.courseB.id;
  courseB2 = (await makeCourse({ teacher: world.teacherB, year: world.year, classNo: 7 })).id;
  courseRO = (await makeCourse({ teacher: world.teacherB, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 })).id;
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  // 라이브러리 시험은 파일마다 자료·소단원을 새로 만든다(앞 시험의 것이 목록에 섞이지 않게)
  await db.problemView.deleteMany();
  await db.problemImage.deleteMany();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  await db.materialFile.deleteMany();
  await db.material.deleteMany();
  await db.fileBlob.deleteMany();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

// ---- 호출 도우미 ----
/** 트랜잭션 안에서 자기 백엔드 pid를 알아 둔다(잠금을 쥔 쪽을 DB가 알려 주는 상태로 가려내기 위해). */
const backendPid = async (tx: Prisma.TransactionClient): Promise<number> => (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`)[0].pid;

/**
 * pid의 트랜잭션이 쥔 잠금을 기다리는 연결이 생길 때까지 기다린다(고정 대기 대신 DB가 알려 주는 상태를 본다). 워커 풀 시동 같은 지연에 시험이 흔들리지 않고,
 * 앞 시험이 남긴 대기와도 섞이지 않는다.
 */
async function waitUntilBlockedBy(pid: number, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiting > 0) return;
    if (Date.now() > until) throw new Error("잠금을 기다리는 연결이 생기지 않았다");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const list = (as: string | undefined, query = "?kind=materials") => call(libraryGet, "GET", "/api/admin/library", { as, query });
const materialDetail = (as: string | undefined, id: string) => call(libraryMaterialGet, "GET", `/api/admin/library/materials/${id}`, { as, params: { id } });
const unitDetail = (as: string | undefined, id: string) => call(libraryUnitGet, "GET", `/api/admin/library/units/${id}`, { as, params: { id } });
const copy = (as: string | undefined, courseId: string, data: unknown) =>
  call(libraryCopyPost, "POST", `/api/admin/courses/${courseId}/library-copy`, { as, params: { courseId }, body: data });

const uploadImage = async (name: string) => {
  const res = await call(problemImagePost, "POST", `/api/admin/courses/${courseA}/problem-images`, {
    as: sA,
    params: { courseId: courseA },
    query: `?name=${encodeURIComponent(name)}`,
    raw: fixture(name) as BodyInit,
    type: "application/octet-stream",
  });
  expect(res.status).toBe(201);
  return (await body(res)).blobId as string;
};

/** 교사 A의 자료: 공개·고정, 파일(pdf)과 링크 하나씩 */
async function makeSourceMaterial() {
  const created = await call(materialsPost, "POST", `/api/admin/courses/${courseA}/materials`, {
    as: sA,
    params: { courseId: courseA },
    body: { category: "video", title: "A의 자료", bodyMd: "**굵게** 본문", pinned: true, published: true },
  });
  expect(created.status).toBe(201);
  const material = (await body(created)).material as Json;
  const upload = await call(attachPost, "POST", `/api/admin/courses/${courseA}/materials/${material.id}/files`, {
    as: sA,
    params: { courseId: courseA, materialId: material.id },
    query: "?name=sample.pdf",
    raw: fixture("sample.pdf") as BodyInit,
    type: "application/octet-stream",
  });
  expect(upload.status).toBe(201);
  const link = await call(attachPost, "POST", `/api/admin/courses/${courseA}/materials/${material.id}/files`, {
    as: sA,
    params: { courseId: courseA, materialId: material.id },
    body: { url: "https://youtu.be/dQw4w9WgXcQ", title: "영상" },
  });
  expect(link.status).toBe(201);
  const file = (await db.materialFile.findFirstOrThrow({ where: { materialId: material.id, blobId: { not: null } } }));
  return { id: material.id as string, blobId: file.blobId!, fileId: file.id };
}

/** 교사 A의 소단원: 해설 공개 켬, 문항 둘(하: 본문·정답에 그림, 중: 해설에 그림), 공개 상태, 학생 열람 기록 한 건 */
async function makeSourceUnit() {
  const unit = await db.unit.create({ data: { courseId: courseA, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1, solutionVisibleLow: true, solutionVisibleMid: true } });
  const imgA = await uploadImage("sample.png");
  const imgB = await uploadImage("sample.jpg");
  const post = async (data: Json) => {
    const res = await call(problemsPost, "POST", `/api/admin/courses/${courseA}/units/${unit.id}/problems`, { as: sA, params: { courseId: courseA, unitId: unit.id }, body: data });
    expect(res.status).toBe(201);
    return (await body(res)).problem.id as string;
  };
  const low = await post({ difficulty: "low", bodyMd: `본문 ![그림](blob:${imgA})`, answerMd: `정답 ![그림](blob:${imgA})`, solutionMd: "해설" });
  const mid = await post({ difficulty: "mid", bodyMd: "중간 문항 $x^2$", answerMd: "3", solutionMd: `해설 ![그림](blob:${imgB})` });
  await db.problem.updateMany({ where: { unitId: unit.id }, data: { published: true } });
  await db.problemView.create({ data: { problemId: low, studentId: world.studentA1.id, dwellMs: 1234 } });
  return { unit, low, mid, imgA, imgB };
}

const storedExists = async (blobId: string) => {
  const blob = await db.fileBlob.findUnique({ where: { id: blobId } });
  return { row: blob !== null, file: blob ? existsSync(pathForKey(blob.storageKey)) : null };
};

// ---- 권한 ----
describe("권한 표: 무세션 401, 학생 403, 교사만 통과", () => {
  it("라이브러리 목록·상세·복사 라우트", async () => {
    const material = await makeSourceMaterial();
    const { unit } = await makeSourceUnit();
    const requests: ((as: string | undefined) => Promise<Response>)[] = [
      (as) => list(as),
      (as) => materialDetail(as, material.id),
      (as) => unitDetail(as, unit.id),
      (as) => copy(as, courseB, { kind: "material", id: material.id }),
    ];
    for (const run of requests) {
      expect((await run(undefined)).status).toBe(401);
      expect((await run(stB)).status).toBe(403);
    }
    await whilePasswordChangePending(world.teacherB.id, async () => {
      for (const run of requests) expect((await run(sB)).status).toBe(403);
    });
    expect((await list(sB)).status).toBe(200);
    expect((await materialDetail(sB, material.id)).status).toBe(200);
    expect((await unitDetail(sB, unit.id)).status).toBe(200);
    expect((await copy(sB, courseB, { kind: "material", id: material.id })).status).toBe(201);
  });

  it("복사는 내 강좌로만: 남의 강좌 id에는 403이고 DB가 바뀌지 않는다(양성 대조 포함)", async () => {
    const material = await makeSourceMaterial();
    const { unit, low } = await makeSourceUnit();
    const unitB = await db.unit.create({ data: { courseId: courseB, chapter: "c", section: "1", title: "B의 소단원", sort: 1 } });
    const routes: IsolationRoute[] = [
      { name: "자료 복사", handler: libraryCopyPost as never, method: "POST", path: `/api/admin/courses/${courseB}/library-copy`, params: { courseId: courseB }, body: { kind: "material", id: material.id } },
      { name: "소단원 복사", handler: libraryCopyPost as never, method: "POST", path: `/api/admin/courses/${courseB}/library-copy`, params: { courseId: courseB }, body: { kind: "unit", id: unit.id } },
      { name: "문항 복사", handler: libraryCopyPost as never, method: "POST", path: `/api/admin/courses/${courseB}/library-copy`, params: { courseId: courseB }, body: { kind: "problem", id: low, targetUnitId: unitB.id } },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sA, teacherId: world.teacherA.id, ownerSession: sB });
  });
});

// ---- 읽기 ----
describe("목록·상세 읽기", () => {
  it("교사 B가 교사 A의 자료·소단원을 읽는다. 목록에는 제목·종류·소유 교사·강좌·수정 시각만 있고 학생 수치는 없다", async () => {
    const material = await makeSourceMaterial();
    const { unit } = await makeSourceUnit();
    const materials = await body(await list(sB, "?kind=materials"));
    expect(materials.items).toHaveLength(1);
    expect(Object.keys(materials.items[0]).sort()).toEqual(["courseLabel", "id", "kind", "ownerEmail", "title", "updatedAt"]);
    expect(materials.items[0]).toMatchObject({ id: material.id, kind: "material", title: "A의 자료", ownerEmail: world.teacherA.email });
    expect(materials.items[0].courseLabel).toContain("수학 1학년 1반");

    const units = await body(await list(sB, "?kind=units"));
    expect(units.items).toHaveLength(1);
    expect(Object.keys(units.items[0]).sort()).toEqual(["courseLabel", "id", "kind", "ownerEmail", "title", "updatedAt"]);
    expect(units.items[0]).toMatchObject({ id: unit.id, kind: "unit", title: "다항식", updatedAt: null });
    // 열람 기록이 있어도 응답 어디에도 학생·열람 값이 없다
    expect(JSON.stringify([materials, units])).not.toMatch(/dwell|view|student|가학생|1234/i);
  });

  it("kind가 없거나 모르는 값이면 400", async () => {
    expect((await list(sB, "")).status).toBe(400);
    expect((await list(sB, "?kind=bogus")).status).toBe(400);
  });

  it("자료 상세: 렌더한 본문과 첨부(파일·링크)", async () => {
    const material = await makeSourceMaterial();
    const res = await materialDetail(sB, material.id);
    expect(res.status).toBe(200);
    const { material: detail } = await body(res);
    expect(detail.bodyHtml).toContain("<strong>굵게</strong>");
    expect(detail.files.map((f: Json) => f.kind)).toEqual(["pdf", "video_link"]);
    expect(detail.files[0].blob).toMatchObject({ name: "sample.pdf" });
    expect(Object.keys(detail).sort()).toEqual(["bodyHtml", "category", "courseLabel", "files", "id", "kind", "ownerEmail", "title", "updatedAt"]);
    // 라이브러리에서 본 파일은 교사 파일 경로로 열린다(모든 교사)
    expect((await call(adminFileGet, "GET", `/api/admin/files/${detail.files[0].id}`, { as: sB, params: { fileId: detail.files[0].id } })).status).toBe(200);
  });

  it("소단원 상세: 문항(정답·해설 포함, 그림 주소는 교사 그림 경로)만, 학생 값 없음", async () => {
    const { unit, low, imgA, imgB, mid } = await makeSourceUnit();
    const res = await unitDetail(sB, unit.id);
    expect(res.status).toBe(200);
    const { unit: detail } = await body(res);
    expect(detail).toMatchObject({ id: unit.id, title: "다항식", chapter: "1. 수와 식", section: "1-1" });
    expect(detail.problems.map((p: Json) => [p.id, p.difficulty])).toEqual([[low, "low"], [mid, "mid"]]);
    expect(detail.problems[0].bodyHtml).toContain(`/api/admin/problems/${low}/images/${imgA}`);
    expect(detail.problems[1].solutionHtml).toContain(`/api/admin/problems/${mid}/images/${imgB}`);
    expect(Object.keys(detail.problems[0]).sort()).toEqual(["answerHtml", "bodyHtml", "difficulty", "id", "solutionHtml", "sort"]);
    expect(JSON.stringify(detail)).not.toMatch(/dwell|view|student|1234/i);
  });

  it("없는 id·형식 오류는 404", async () => {
    expect((await materialDetail(sB, crypto.randomUUID())).status).toBe(404);
    expect((await materialDetail(sB, "nope")).status).toBe(404);
    expect((await unitDetail(sB, crypto.randomUUID())).status).toBe(404);
    expect((await unitDetail(sB, "nope")).status).toBe(404);
  });
});

// ---- 복사 ----
describe("자료 복사", () => {
  it("분류를 그대로 복사하고 미리보기 응답에도 싣는다 (ADR 0026)", async () => {
    const source = await makeSourceMaterial();
    const detail = (await body(await materialDetail(sB, source.id))).material as Json;
    expect(detail.category).toBe("video");
    const res = await copy(sB, courseB, { kind: "material", id: source.id });
    expect(res.status).toBe(201);
    const copied = await db.material.findFirstOrThrow({ where: { courseId: courseB, copiedFromId: source.id } });
    expect(copied.category).toBe("video");
  });

  it("글·첨부를 내 강좌로 복사한다: 미공개·고정 해제, 출처 기록, 파일은 같은 blob을 가리킨다(파일 복제 없음)", async () => {
    const source = await makeSourceMaterial();
    const blobsBefore = await db.fileBlob.count();
    const res = await copy(sB, courseB, { kind: "material", id: source.id });
    expect(res.status).toBe(201);
    const { copy: made } = await body(res);
    expect(made).toMatchObject({ kind: "material", courseId: courseB });

    const row = await db.material.findUniqueOrThrow({ where: { id: made.id }, include: { files: { orderBy: { sort: "asc" } } } });
    const original = await db.material.findUniqueOrThrow({ where: { id: source.id }, include: { files: { orderBy: { sort: "asc" } } } });
    expect(row).toMatchObject({ courseId: courseB, copiedFromId: source.id, published: false, pinned: false, title: original.title, bodyMd: original.bodyMd, bodyHtml: original.bodyHtml, renderVersion: original.renderVersion });
    expect(original).toMatchObject({ published: true, pinned: true }); // 원본은 그대로
    expect(row.files.map((f) => [f.kind, f.title, f.sort, f.blobId, f.externalUrl])).toEqual(original.files.map((f) => [f.kind, f.title, f.sort, f.blobId, f.externalUrl]));
    expect(row.files.map((f) => f.id)).not.toEqual(original.files.map((f) => f.id));
    expect(await db.fileBlob.count()).toBe(blobsBefore);
    expect(await db.materialFile.count({ where: { blobId: source.blobId } })).toBe(2); // 참조 수 +1
    expect(await db.auditLog.count({ where: { action: "library.copy", actorId: world.teacherB.id, courseId: courseB } })).toBe(1);
  });

  it("참조 수 시나리오: 복사 → 원본 삭제 → 사본의 파일은 남는다 → 사본 삭제 → 파일이 사라진다", async () => {
    const source = await makeSourceMaterial();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "material", id: source.id }));
    const copiedFile = await db.materialFile.findFirstOrThrow({ where: { materialId: made.id, blobId: { not: null } } });

    expect((await call(materialDelete, "DELETE", `/api/admin/courses/${courseA}/materials/${source.id}`, { as: sA, params: { courseId: courseA, materialId: source.id } })).status).toBe(200);
    expect(await storedExists(source.blobId)).toEqual({ row: true, file: true });
    expect(await db.material.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ copiedFromId: null }); // 출처 표시만 사라진다
    const open = await call(adminFileGet, "GET", `/api/admin/files/${copiedFile.id}`, { as: sB, params: { fileId: copiedFile.id } });
    expect(open.status).toBe(200);
    expect((await open.arrayBuffer()).byteLength).toBe(fixture("sample.pdf").byteLength);

    expect((await call(materialDelete, "DELETE", `/api/admin/courses/${courseB}/materials/${made.id}`, { as: sB, params: { courseId: courseB, materialId: made.id } })).status).toBe(200);
    expect(await storedExists(source.blobId)).toEqual({ row: false, file: null });
  });

  it("경합: 복사가 읽은 원본을 다른 요청이 마지막 참조까지 지우면(커밋 전에 복사가 참조를 걸려 함) 409로 끝나고 사본이 남지 않는다", async () => {
    const source = await makeSourceMaterial();
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => (commit = resolve));
    let deleted!: () => void;
    const deletedInTx = new Promise<void>((resolve) => (deleted = resolve));
    let deleterPid = 0;
    const deleter = db.$transaction(async (tx) => {
      deleterPid = await backendPid(tx);
      await tx.materialFile.deleteMany({ where: { materialId: source.id } });
      await tx.material.delete({ where: { id: source.id } });
      await releaseBlob(tx, source.blobId); // blob 행을 잠그고 지운다(커밋 전)
      deleted();
      await gate;
    });
    await deletedInTx;
    const pending = copy(sB, courseB, { kind: "material", id: source.id }); // 아직 보이는 원본을 읽고 참조를 걸려다 기다린다
    await waitUntilBlockedBy(deleterPid); // 복사가 지우는 쪽의 잠금을 기다리는 자리까지 갔다
    commit();
    await deleter;
    const res = await pending;
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("conflict");
    expect(await db.material.count({ where: { courseId: courseB } })).toBe(0);
    expect(await db.materialFile.count()).toBe(0);
  });
});

// blob 잠금 순서(ADR 0018 이력 #55 (3)): blob을 잠그거나 참조를 걸어 KEY SHARE를 일으키는 코드는 모두 blob id 순서를 쓴다. 한쪽이 높은 id → 낮은 id로 돌면 반대쪽과 교착한다(40P01).
// 두 시험 모두 게시판 요청이 [높은 id, 낮은 id] 순으로 다루는 그림을 갖고, 게이트를 쥔 다른 트랜잭션이 낮은 id → 높은 id 순으로 blob에 손댄다. 정렬이 없으면 둘 중 하나가 교착으로 중단된다.
describe("경합: blob 잠금 순서", () => {
  const LOW = "00000000-0000-4000-8000-000000000001";
  const HIGH = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const makeBlobs = () =>
    Promise.all([LOW, HIGH].map((id) => db.fileBlob.create({ data: { id, storageKey: `race/${id}`, originalName: "x.png", mime: "image/png", size: 1, sha256: "0".repeat(64), createdByTeacherId: world.teacherA.id } })));

  /** 게이트를 쥔 트랜잭션: first를 먼저 처리하고 알린 뒤, commit()이 불리면 second를 처리하고 끝낸다. */
  function holder(first: (tx: Prisma.TransactionClient) => Promise<unknown>, second: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => (commit = resolve));
    let started!: () => void;
    const firstDone = new Promise<void>((resolve) => (started = resolve));
    let pid = 0;
    const done = db.$transaction(async (tx) => {
      pid = await backendPid(tx);
      await first(tx);
      started();
      await gate;
      await second(tx);
    });
    return { firstDone, commit, done, pid: () => pid };
  }

  it("문항 삭제: 그림이 [높은 id, 낮은 id] 순인 문항을 지우는 동안 다른 요청이 낮은 id → 높은 id 순으로 참조를 걸어도 둘 다 끝난다(500·교착 없음)", async () => {
    await makeBlobs();
    const unit = await db.unit.create({ data: { courseId: courseA, chapter: "c", section: "1", title: "t", sort: 1 } });
    const doomed = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "지울 문항" } });
    const other = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "다른 문항", sort: 2 } });
    await db.problemImage.create({ data: { problemId: doomed.id, blobId: HIGH, field: "body" } });
    await db.problemImage.create({ data: { problemId: doomed.id, blobId: LOW, field: "body" } });

    const hold = holder(
      (tx) => tx.problemImage.create({ data: { problemId: other.id, blobId: LOW, field: "body" } }), // 낮은 id에 KEY SHARE
      (tx) => tx.problemImage.create({ data: { problemId: other.id, blobId: HIGH, field: "body" } }), // 높은 id에도 KEY SHARE
    );
    await hold.firstDone;
    const deleting = call(problemDelete, "DELETE", `/api/admin/courses/${courseA}/units/${unit.id}/problems/${doomed.id}`, {
      as: sA,
      params: { courseId: courseA, unitId: unit.id, problemId: doomed.id },
    });
    await waitUntilBlockedBy(hold.pid()); // 삭제가 blob 잠금을 기다리는 자리까지 갔다
    hold.commit();
    const [held, deleted] = await Promise.allSettled([hold.done, deleting]);
    expect(held.status, held.status === "rejected" ? String(held.reason) : "").toBe("fulfilled");
    expect(deleted.status).toBe("fulfilled");
    expect((deleted as PromiseFulfilledResult<Response>).value.status, "교착으로 중단되지 않고 지워진다").toBe(204);
    expect(await db.problem.count({ where: { id: doomed.id } })).toBe(0);
    expect(await db.problemImage.count({ where: { problemId: other.id } })).toBe(2); // 다른 문항의 참조는 그대로
    expect(await db.fileBlob.count({ where: { id: { in: [LOW, HIGH] } } })).toBe(2); // 참조가 남아 blob도 남는다
  });

  it("문항 저장: 본문이 [높은 id, 낮은 id] 순으로 그림을 참조해도, 낮은 id → 높은 id 순으로 blob을 잠그는 요청과 교착하지 않는다", async () => {
    await makeBlobs();
    const unit = await db.unit.create({ data: { courseId: courseA, chapter: "c", section: "1", title: "t", sort: 1 } });
    const hold = holder(
      (tx) => tx.$queryRaw`SELECT id FROM file_blobs WHERE id = ${LOW}::uuid FOR UPDATE`, // 해제 절차처럼 낮은 id를 먼저 잠근다
      (tx) => tx.$queryRaw`SELECT id FROM file_blobs WHERE id = ${HIGH}::uuid FOR UPDATE`,
    );
    await hold.firstDone;
    const saving = call(problemsPost, "POST", `/api/admin/courses/${courseA}/units/${unit.id}/problems`, {
      as: sA,
      params: { courseId: courseA, unitId: unit.id },
      body: { difficulty: "low", bodyMd: `![그림](blob:${HIGH}) ![그림](blob:${LOW})` },
    });
    await waitUntilBlockedBy(hold.pid()); // 저장이 참조 INSERT의 blob 잠금을 기다리는 자리까지 갔다
    hold.commit();
    const [held, saved] = await Promise.allSettled([hold.done, saving]);
    expect(held.status, held.status === "rejected" ? String(held.reason) : "").toBe("fulfilled");
    expect(saved.status).toBe("fulfilled");
    const status = (saved as PromiseFulfilledResult<Response>).value.status;
    expect(status, "교착으로 중단되지 않고 저장된다").toBe(201); // 낮은 id 잠금이 풀리길 기다렸다가 저장된다
    expect(await db.problemImage.count()).toBe(2);
  });
});

describe("소단원 복사", () => {
  it("소속 문항을 모두 복사한다: 미공개, 출처·순서·난이도·원문·렌더 결과를 그대로, 그림은 같은 blob을 가리키고, 열람 기록은 옮기지 않는다", async () => {
    const source = await makeSourceUnit();
    await db.unit.create({ data: { courseId: courseB, chapter: "기존", section: "0", title: "B의 기존 소단원", sort: 4 } });
    const blobsBefore = await db.fileBlob.count();
    const res = await copy(sB, courseB, { kind: "unit", id: source.unit.id });
    expect(res.status).toBe(201);
    const { copy: made } = await body(res);
    expect(made).toMatchObject({ kind: "unit", courseId: courseB, problems: 2 });

    const unit = await db.unit.findUniqueOrThrow({ where: { id: made.id } });
    expect(unit).toMatchObject({ courseId: courseB, copiedFromId: source.unit.id, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 5 });
    expect(unit).toMatchObject({ solutionVisibleLow: false, solutionVisibleMid: false, solutionVisibleHigh: false }); // 해설 공개는 내가 다시 정한다

    const copies = await db.problem.findMany({ where: { unitId: made.id }, orderBy: [{ difficulty: "asc" }, { sort: "asc" }], include: { images: true } });
    const originals = await db.problem.findMany({ where: { unitId: source.unit.id }, orderBy: [{ difficulty: "asc" }, { sort: "asc" }], include: { images: true } });
    expect(copies).toHaveLength(2);
    copies.forEach((c, i) => {
      const o = originals[i];
      expect(c).toMatchObject({ published: false, copiedFromId: o.id, difficulty: o.difficulty, sort: o.sort, bodyMd: o.bodyMd, answerMd: o.answerMd, solutionMd: o.solutionMd });
      expect({ b: c.bodyHtml, a: c.answerHtml, s: c.solutionHtml, v: c.renderVersion }).toEqual({ b: o.bodyHtml, a: o.answerHtml, s: o.solutionHtml, v: o.renderVersion });
      expect(c.id).not.toBe(o.id);
      expect(c.images.map((img) => `${img.field}:${img.blobId}`).sort()).toEqual(o.images.map((img) => `${img.field}:${img.blobId}`).sort());
      expect(c.bodyHtml).not.toContain("/api/"); // 저장된 HTML은 자리표시자만 가진다(원본 강좌 경로가 들어 있지 않다)
    });
    expect(originals.every((o) => o.published)).toBe(true); // 원본은 그대로
    expect(await db.fileBlob.count()).toBe(blobsBefore); // 그림 파일은 복제하지 않는다
    expect(await db.problemImage.count({ where: { blobId: source.imgA } })).toBe(4); // 원본 본문·정답 + 사본 본문·정답
    expect(await db.problemView.count({ where: { problemId: { in: copies.map((c) => c.id) } } })).toBe(0); // 학생 데이터는 복사하지 않는다
    expect(await db.problemView.count()).toBe(1);
  });

  it("사본의 그림 주소는 응답할 때 사본의 강좌·문항으로 바뀐다: 원본 강좌 경로가 새지 않고 B의 학생이 그림을 받는다", async () => {
    const source = await makeSourceUnit();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "unit", id: source.unit.id }));
    await db.problem.updateMany({ where: { unitId: made.id }, data: { published: true } });
    await db.unit.update({ where: { id: made.id }, data: { solutionVisibleMid: true } });
    const copiedLow = await db.problem.findFirstOrThrow({ where: { unitId: made.id, difficulty: "low" } });
    const copiedMid = await db.problem.findFirstOrThrow({ where: { unitId: made.id, difficulty: "mid" } });

    const res = await call(studentProblemsGet, "GET", `/api/courses/${courseB}/units/${made.id}/problems`, { as: stB, params: { courseId: courseB, unitId: made.id } });
    expect(res.status).toBe(200);
    const { problems } = await body(res);
    const text = JSON.stringify(problems);
    expect(problems.find((p: Json) => p.id === copiedLow.id).bodyHtml).toContain(`src="/api/courses/${courseB}/problems/${copiedLow.id}/images/${source.imgA}"`);
    expect(text).not.toContain(courseA);
    expect(text).not.toContain(source.low);
    expect(text).not.toContain("/blob-ref/");

    const image = await call(studentImageGet, "GET", `/api/courses/${courseB}/problems/${copiedLow.id}/images/${source.imgA}`, { as: stB, params: { courseId: courseB, problemId: copiedLow.id, blobId: source.imgA } });
    expect(image.status).toBe(200);
    // 해설의 그림도 사본의 소단원 설정(solution_visible_mid)을 따른다
    const solution = await call(studentImageGet, "GET", `/api/courses/${courseB}/problems/${copiedMid.id}/images/${source.imgB}`, { as: stB, params: { courseId: courseB, problemId: copiedMid.id, blobId: source.imgB } });
    expect(solution.status).toBe(200);
    // 원본 문항의 그림 경로를 B의 학생이 읽을 수는 없다
    const theirs = await call(studentImageGet, "GET", `/api/courses/${courseB}/problems/${source.low}/images/${source.imgA}`, { as: stB, params: { courseId: courseB, problemId: source.low, blobId: source.imgA } });
    expect(theirs.status).toBe(403);
    expect((await call(studentImageGet, "GET", `/api/courses/${courseA}/problems/${source.low}/images/${source.imgA}`, { as: stA, params: { courseId: courseA, problemId: source.low, blobId: source.imgA } })).status).toBe(200); // 원본은 A의 학생에게 그대로
  });

  it("참조 수 시나리오: 원본 문항을 지워도 사본의 그림이 남고, 사본을 지우면 파일이 사라진다", async () => {
    const source = await makeSourceUnit();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "unit", id: source.unit.id }));
    const copiedProblems = await db.problem.findMany({ where: { unitId: made.id } });

    for (const id of [source.low, source.mid]) {
      const res = await call(problemDelete, "DELETE", `/api/admin/courses/${courseA}/units/${source.unit.id}/problems/${id}`, { as: sA, params: { courseId: courseA, unitId: source.unit.id, problemId: id } });
      expect(res.status).toBe(204);
    }
    expect((await call(unitDelete, "DELETE", `/api/admin/courses/${courseA}/units/${source.unit.id}`, { as: sA, params: { courseId: courseA, unitId: source.unit.id } })).status).toBe(204);
    expect(await storedExists(source.imgA)).toEqual({ row: true, file: true });
    expect(await storedExists(source.imgB)).toEqual({ row: true, file: true });
    expect(await db.unit.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ copiedFromId: null });

    for (const problem of copiedProblems) {
      const res = await call(problemDelete, "DELETE", `/api/admin/courses/${courseB}/units/${made.id}/problems/${problem.id}`, { as: sB, params: { courseId: courseB, unitId: made.id, problemId: problem.id } });
      expect(res.status).toBe(204);
    }
    expect(await storedExists(source.imgA)).toEqual({ row: false, file: null });
    expect(await storedExists(source.imgB)).toEqual({ row: false, file: null });
  });
});

describe("문항 복사", () => {
  it("내 소단원으로 복사한다: 난이도 묶음의 맨 끝 순서, 미공개, 출처, 그림 참조", async () => {
    const source = await makeSourceUnit();
    const target = await db.unit.create({ data: { courseId: courseB, chapter: "c", section: "1", title: "B의 소단원", sort: 1 } });
    await db.problem.create({ data: { unitId: target.id, difficulty: "low", bodyMd: "기존", sort: 3 } });
    const res = await copy(sB, courseB, { kind: "problem", id: source.low, targetUnitId: target.id });
    expect(res.status).toBe(201);
    const { copy: made } = await body(res);
    expect(made).toMatchObject({ kind: "problem", courseId: courseB, unitId: target.id });
    const row = await db.problem.findUniqueOrThrow({ where: { id: made.id }, include: { images: true } });
    expect(row).toMatchObject({ unitId: target.id, copiedFromId: source.low, published: false, difficulty: "low", sort: 4 });
    expect(row.images.map((i) => `${i.field}:${i.blobId}`).sort()).toEqual([`answer:${source.imgA}`, `body:${source.imgA}`]);
    expect(await db.problem.findUniqueOrThrow({ where: { id: source.low } })).toMatchObject({ published: true, unitId: source.unit.id });
    expect(await db.auditLog.count({ where: { action: "library.copy", actorId: world.teacherB.id } })).toBe(1);
  });

  it("targetUnitId: 문항은 필수(400), 남의 소단원·내 다른 강좌의 소단원·없는 id는 403, 자료·소단원 복사에는 쓸 수 없다(400)", async () => {
    const source = await makeSourceUnit();
    const mine = await db.unit.create({ data: { courseId: courseB, chapter: "c", section: "1", title: "B의 소단원", sort: 1 } });
    const inOtherCourse = await db.unit.create({ data: { courseId: courseB2, chapter: "c", section: "1", title: "B의 다른 강좌 소단원", sort: 1 } });
    const material = await makeSourceMaterial();
    const before = await dbSnapshot();

    expect((await copy(sB, courseB, { kind: "problem", id: source.low })).status).toBe(400);
    expect((await copy(sB, courseB, { kind: "problem", id: source.low, targetUnitId: "nope" })).status).toBe(400);
    for (const targetUnitId of [source.unit.id, inOtherCourse.id, crypto.randomUUID()]) {
      const res = await copy(sB, courseB, { kind: "problem", id: source.low, targetUnitId });
      expect(res.status, targetUnitId).toBe(403);
      expect(await errorCode(res)).toBe("forbidden");
    }
    expect((await copy(sB, courseB, { kind: "material", id: material.id, targetUnitId: mine.id })).status).toBe(400);
    expect((await copy(sB, courseB, { kind: "unit", id: source.unit.id, targetUnitId: mine.id })).status).toBe(400);
    expect(await dbSnapshot()).toBe(before);

    expect((await copy(sB, courseB2, { kind: "problem", id: source.low, targetUnitId: inOtherCourse.id })).status).toBe(201); // 대조: 그 강좌의 내 소단원이면 된다
  });
});

describe("복사 요청 검사", () => {
  it("kind·id·모르는 키 검사: 400, 없는 원본 404, 읽기 전용 학년도 409(아무것도 만들지 않는다)", async () => {
    const material = await makeSourceMaterial();
    const source = await makeSourceUnit();
    const before = await dbSnapshot();
    for (const data of [{}, { kind: "folder", id: material.id }, { kind: "material" }, { kind: "material", id: "nope" }, { kind: "material", id: material.id, extra: 1 }]) {
      expect((await copy(sB, courseB, data)).status, JSON.stringify(data)).toBe(400);
    }
    for (const kind of ["material", "unit"]) expect((await copy(sB, courseB, { kind, id: crypto.randomUUID() })).status).toBe(404);
    const unitB = await db.unit.create({ data: { courseId: courseB, chapter: "c", section: "1", title: "t", sort: 1 } });
    expect((await copy(sB, courseB, { kind: "problem", id: crypto.randomUUID(), targetUnitId: unitB.id })).status).toBe(404);
    await db.unit.delete({ where: { id: unitB.id } });
    expect(await dbSnapshot()).toBe(before);

    const unitRO = await db.unit.create({ data: { courseId: courseRO, chapter: "c", section: "1", title: "t", sort: 1 } });
    const beforeRO = await dbSnapshot();
    for (const data of [{ kind: "material", id: material.id }, { kind: "unit", id: source.unit.id }, { kind: "problem", id: source.low, targetUnitId: unitRO.id }]) {
      const res = await copy(sB, courseRO, data);
      expect(res.status, JSON.stringify(data)).toBe(409);
      expect(await errorCode(res)).toBe("read_only");
    }
    expect(await dbSnapshot()).toBe(beforeRO);
  });

  it("내 자료·내 소단원도 내 다른 강좌로 복사할 수 있다", async () => {
    const material = await makeSourceMaterial();
    expect((await copy(sA, courseA, { kind: "material", id: material.id })).status).toBe(201);
    expect(await db.material.count({ where: { courseId: courseA } })).toBe(2);
  });
});

// ---- 원본 수정·삭제는 소유 교사만 ----
describe("원본 수정·삭제: 소유 교사만 (다른 교사는 403)", () => {
  it("교사 B가 A의 강좌 경로로 자료·소단원·문항을 고치거나 지우면 403이고 DB가 그대로다", async () => {
    const material = await makeSourceMaterial();
    const source = await makeSourceUnit();
    const routes: IsolationRoute[] = [
      { name: "자료 수정", handler: materialPatch as never, method: "PATCH", path: `/api/admin/courses/${courseA}/materials/${material.id}`, params: { courseId: courseA, materialId: material.id }, body: { title: "바꿈" } },
      { name: "자료 삭제", handler: materialDelete as never, method: "DELETE", path: `/api/admin/courses/${courseA}/materials/${material.id}`, params: { courseId: courseA, materialId: material.id } },
      { name: "소단원 수정", handler: unitPatch as never, method: "PATCH", path: `/api/admin/courses/${courseA}/units/${source.unit.id}`, params: { courseId: courseA, unitId: source.unit.id }, body: { title: "바꿈" } },
      { name: "소단원 삭제", handler: unitDelete as never, method: "DELETE", path: `/api/admin/courses/${courseA}/units/${source.unit.id}`, params: { courseId: courseA, unitId: source.unit.id } },
      { name: "문항 수정", handler: problemPatch as never, method: "PATCH", path: `/api/admin/courses/${courseA}/units/${source.unit.id}/problems/${source.low}`, params: { courseId: courseA, unitId: source.unit.id, problemId: source.low }, body: { published: false } },
      { name: "문항 삭제", handler: problemDelete as never, method: "DELETE", path: `/api/admin/courses/${courseA}/units/${source.unit.id}/problems/${source.low}`, params: { courseId: courseA, unitId: source.unit.id, problemId: source.low } },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sB, teacherId: world.teacherB.id });
  });

  it("복사한 사본을 B가 고쳐도 원본은 그대로다(동기화 없음)", async () => {
    const material = await makeSourceMaterial();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "material", id: material.id }));
    const res = await call(materialPatch, "PATCH", `/api/admin/courses/${courseB}/materials/${made.id}`, { as: sB, params: { courseId: courseB, materialId: made.id }, body: { title: "B가 바꿈", bodyMd: "새 글" } });
    expect(res.status).toBe(200);
    expect(await db.material.findUniqueOrThrow({ where: { id: material.id } })).toMatchObject({ title: "A의 자료", bodyMd: "**굵게** 본문" });
  });
});
