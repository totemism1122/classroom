import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PUT as unitsOrderPut } from "@/app/api/admin/courses/[courseId]/units/order/route";
import { GET as adminUnitsGet, POST as adminUnitsPost } from "@/app/api/admin/courses/[courseId]/units/route";
import { PATCH as unitPatch, DELETE as unitDelete } from "@/app/api/admin/courses/[courseId]/units/[unitId]/route";
import { PUT as problemsOrderPut } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/order/route";
import { DELETE as problemDelete, PATCH as problemPatch } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/[problemId]/route";
import { GET as adminProblemsGet, POST as adminProblemsPost } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/route";
import { GET as problemImageGet, POST as problemImagePost } from "@/app/api/admin/courses/[courseId]/problem-images/route";
import { POST as previewPost } from "@/app/api/admin/courses/[courseId]/problems/preview/route";
import { GET as adminImageGet } from "@/app/api/admin/problems/[problemId]/images/[blobId]/route";
import { GET as studentAnswerGet } from "@/app/api/courses/[courseId]/problems/[problemId]/answer/route";
import { GET as studentImageGet } from "@/app/api/courses/[courseId]/problems/[problemId]/images/[blobId]/route";
import { GET as studentProblemsGet } from "@/app/api/courses/[courseId]/units/[unitId]/problems/route";
import { GET as studentUnitsGet } from "@/app/api/courses/[courseId]/units/route";
import { API_CSP } from "@/lib/csp";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { FILE_CSP } from "@/modules/files/serve";
import { pathForKey } from "@/modules/files/storage";
import { getProblem, listProblemSummaries, previewProblem } from "@/modules/problems/problems";
import { MARKDOWN_LIMITS } from "@/modules/problems/render";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, whilePasswordChangePending, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 소단원·문항 API와 마크다운 렌더(ADR 0018, #51). 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));

let world: World;
let filesDir: string;
let sA: string; // 교사 A(owner) — courseA
let sB: string; // 교사 B — courseB
let stA: string; // 학생 A1 — courseA
let stB: string; // 학생 B1 — courseB
let adminA: string; // `/api/admin/courses/${courseA}`
let courseA: string;
// courseA·courseB: 교사 A·B의 강좌 id
let courseB: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-problems-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
  courseB = world.courseB.id;
  adminA = `/api/admin/courses/${courseA}`;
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
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

// ---- 호출 도우미 ----
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const body = async (res: Response) => (await json<Json>(res));

const postUnit = (as: string | undefined, courseId: string, data: unknown) => call(adminUnitsPost, "POST", `/api/admin/courses/${courseId}/units`, { as, params: { courseId }, body: data });
const patchUnit = (as: string | undefined, courseId: string, unitId: string, data: unknown) =>
  call(unitPatch, "PATCH", `/api/admin/courses/${courseId}/units/${unitId}`, { as, params: { courseId, unitId }, body: data });
const deleteUnit = (as: string | undefined, courseId: string, unitId: string) =>
  call(unitDelete, "DELETE", `/api/admin/courses/${courseId}/units/${unitId}`, { as, params: { courseId, unitId } });
const postProblem = (as: string | undefined, courseId: string, unitId: string, data: unknown) =>
  call(adminProblemsPost, "POST", `/api/admin/courses/${courseId}/units/${unitId}/problems`, { as, params: { courseId, unitId }, body: data });
const patchProblem = (as: string | undefined, courseId: string, unitId: string, problemId: string, data: unknown) =>
  call(problemPatch, "PATCH", `/api/admin/courses/${courseId}/units/${unitId}/problems/${problemId}`, { as, params: { courseId, unitId, problemId }, body: data });
const deleteProblem = (as: string | undefined, courseId: string, unitId: string, problemId: string) =>
  call(problemDelete, "DELETE", `/api/admin/courses/${courseId}/units/${unitId}/problems/${problemId}`, { as, params: { courseId, unitId, problemId } });
const listAdminProblems = (as: string | undefined, courseId: string, unitId: string) =>
  call(adminProblemsGet, "GET", `/api/admin/courses/${courseId}/units/${unitId}/problems`, { as, params: { courseId, unitId } });

const uploadImage = (as: string | undefined, courseId: string, name: string | null, bytes: Buffer, headers?: Record<string, string>) =>
  call(problemImagePost, "POST", `/api/admin/courses/${courseId}/problem-images`, {
    as,
    params: { courseId },
    query: name === null ? "" : `?name=${encodeURIComponent(name)}`,
    raw: bytes as BodyInit,
    type: "application/octet-stream",
    headers,
  });
const uploadOk = async (name = "sample.png", as = sA, courseId = courseA) => {
  const res = await uploadImage(as, courseId, name, fixture(name));
  expect(res.status).toBe(201);
  return body(res) as Promise<{ blobId: string; markdown: string }>;
};

const studentUnits = (as: string | undefined, courseId: string) => call(studentUnitsGet, "GET", `/api/courses/${courseId}/units`, { as, params: { courseId } });
const studentProblems = (as: string | undefined, courseId: string, unitId: string, query = "") =>
  call(studentProblemsGet, "GET", `/api/courses/${courseId}/units/${unitId}/problems`, { as, params: { courseId, unitId }, query });
const studentAnswer = (as: string | undefined, courseId: string, problemId: string) =>
  call(studentAnswerGet, "GET", `/api/courses/${courseId}/problems/${problemId}/answer`, { as, params: { courseId, problemId } });
const studentImage = (as: string | undefined, courseId: string, problemId: string, blobId: string) =>
  call(studentImageGet, "GET", `/api/courses/${courseId}/problems/${problemId}/images/${blobId}`, { as, params: { courseId, problemId, blobId } });
const adminImage = (as: string | undefined, problemId: string, blobId: string) =>
  call(adminImageGet, "GET", `/api/admin/problems/${problemId}/images/${blobId}`, { as, params: { problemId, blobId } });

const makeUnit = (courseId = courseA, sort = 1) => db.unit.create({ data: { courseId, chapter: "1. 수와 식", section: `1-${sort}`, title: `소단원 ${sort}`, sort } });
const makeProblem = (unitId: string, extra: Partial<{ difficulty: "low" | "mid" | "high"; bodyMd: string; answerMd: string; solutionMd: string; published: boolean; sort: number }> = {}) =>
  db.problem.create({ data: { unitId, difficulty: "low", bodyMd: "본문", published: true, ...extra } });

// ---- 소단원 ----
describe("소단원 CRUD (교사)", () => {
  it("추가는 맨 끝 순서, 목록은 순서대로 문항 수와 함께, 해설 공개는 기본 모두 꺼짐", async () => {
    const a = await body(await postUnit(sA, courseA, { chapter: "1. 수와 식", section: "1-1", title: "다항식" }));
    const b = await body(await postUnit(sA, courseA, { chapter: "1. 수와 식", section: "1-2", title: "인수분해" }));
    expect(a.unit).toMatchObject({ sort: 1, solutionVisible: { low: false, mid: false, high: false } });
    expect(b.unit.sort).toBe(2);
    await makeProblem(a.unit.id);
    const list = await body(await call(adminUnitsGet, "GET", `${adminA}/units`, { as: sA, params: { courseId: courseA } }));
    expect(list.units.map((u: Json) => [u.title, u.problemCount])).toEqual([["다항식", 1], ["인수분해", 0]]);
  });

  it("입력 검사: 빈 값·너무 긴 값·모르는 키는 400", async () => {
    for (const data of [{}, { chapter: "", section: "1", title: "t" }, { chapter: "c", section: "x".repeat(21), title: "t" }, { chapter: "c", section: "1", title: "t", sort: 3 }]) {
      const res = await postUnit(sA, courseA, data);
      expect(res.status, JSON.stringify(data)).toBe(400);
    }
    expect(await db.unit.count()).toBe(0);
  });

  it("수정: 제목과 난이도별 해설 공개(하·중·상)를 바꾼다. 바꿀 항목이 없으면 400", async () => {
    const unit = await makeUnit();
    const res = await patchUnit(sA, courseA, unit.id, { title: "새 제목", solutionVisibleMid: true });
    expect(res.status).toBe(200);
    expect((await body(res)).unit).toMatchObject({ title: "새 제목", solutionVisible: { low: false, mid: true, high: false } });
    expect((await patchUnit(sA, courseA, unit.id, {})).status).toBe(400);
    expect((await patchUnit(sA, courseA, unit.id, { solutionVisibleLow: "yes" })).status).toBe(400);
  });

  it("순서 변경: 모든 id를 새 순서로 보내면 바뀌고, 빠졌거나 모르는 id는 409(400은 형식 오류)", async () => {
    const [u1, u2, u3] = [await makeUnit(courseA, 1), await makeUnit(courseA, 2), await makeUnit(courseA, 3)];
    const put = (ids: unknown) => call(unitsOrderPut, "PUT", `${adminA}/units/order`, { as: sA, params: { courseId: courseA }, body: { ids } });
    expect((await put([u3.id, u1.id, u2.id])).status).toBe(200);
    const order = (await db.unit.findMany({ where: { courseId: courseA }, orderBy: { sort: "asc" } })).map((u) => u.id);
    expect(order).toEqual([u3.id, u1.id, u2.id]);
    expect((await put([u1.id, u2.id])).status).toBe(409);
    expect((await put([u1.id, u2.id, crypto.randomUUID()])).status).toBe(409);
    expect((await put([u1.id, u1.id, u2.id])).status).toBe(400);
    expect((await put(["x"])).status).toBe(400);
    expect((await db.unit.findMany({ where: { courseId: courseA }, orderBy: { sort: "asc" } })).map((u) => u.id)).toEqual(order); // 거부된 요청은 순서를 바꾸지 않는다
  });

  it("삭제: 문항이 없으면 204, 문항이 남아 있으면 409(unit_not_empty), 없는 id는 404", async () => {
    const empty = await makeUnit(courseA, 1);
    const full = await makeUnit(courseA, 2);
    await makeProblem(full.id);
    expect((await deleteUnit(sA, courseA, empty.id)).status).toBe(204);
    const res = await deleteUnit(sA, courseA, full.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("unit_not_empty");
    expect(await db.unit.count({ where: { id: full.id } })).toBe(1);
    expect((await deleteUnit(sA, courseA, crypto.randomUUID())).status).toBe(404);
    expect((await deleteUnit(sA, courseA, "not-a-uuid")).status).toBe(404);
  });

  it("읽기 전용 학년도의 강좌는 쓰기가 409다(읽기는 된다)", async () => {
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    try {
      const unit = await makeUnit();
      expect((await postUnit(sA, courseA, { chapter: "c", section: "1", title: "t" })).status).toBe(409);
      expect((await patchUnit(sA, courseA, unit.id, { title: "x" })).status).toBe(409);
      expect((await deleteUnit(sA, courseA, unit.id)).status).toBe(409);
      expect((await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: "x" })).status).toBe(409);
      expect((await call(adminUnitsGet, "GET", `${adminA}/units`, { as: sA, params: { courseId: courseA } })).status).toBe(200);
    } finally {
      await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: false } });
    }
  });
});

// ---- 문항 ----
describe("문항 CRUD (교사)", () => {
  it("추가: 비공개로 시작하고 난이도별로 맨 끝 순서이며, 목록에 원문과 렌더한 HTML이 있다", async () => {
    const unit = await makeUnit();
    const first = await body(await postProblem(sA, courseA, unit.id, { difficulty: "mid", bodyMd: "**굵게** $x^2$", answerMd: "정답 3", solutionMd: "해설 글" }));
    const second = await body(await postProblem(sA, courseA, unit.id, { difficulty: "mid", bodyMd: "둘째" }));
    const other = await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: "하" }));
    expect(first.problem).toMatchObject({ published: false, sort: 1, answerMd: "정답 3", solutionMd: "해설 글" });
    expect(first.problem.bodyHtml).toContain("<strong>굵게</strong>");
    expect(first.problem.bodyHtml).toContain('class="katex"');
    expect(first.problem.answerHtml).toBe("<p>정답 3</p>");
    expect(second.problem.sort).toBe(2);
    expect(other.problem.sort).toBe(1); // 난이도마다 따로 센다
    const list = await body(await listAdminProblems(sA, courseA, unit.id));
    expect(list.problems.map((p: Json) => [p.difficulty, p.sort])).toEqual([["low", 1], ["mid", 1], ["mid", 2]]);
  });

  it("입력 검사: 난이도·본문 필수, 길이 20,000자, NUL 거부, 모르는 키", async () => {
    const unit = await makeUnit();
    const bad: unknown[] = [
      {},
      { difficulty: "low" },
      { difficulty: "low", bodyMd: "   " },
      { difficulty: "easy", bodyMd: "x" },
      { difficulty: "low", bodyMd: "x".repeat(20_001) },
      { difficulty: "low", bodyMd: "x", answerMd: "y".repeat(20_001) },
      { difficulty: "low", bodyMd: "x", solutionMd: 5 },
      { difficulty: "low", bodyMd: "a\u0000b" },
      { difficulty: "low", bodyMd: "x", published: "yes" },
      { difficulty: "low", bodyMd: "x", unitId: unit.id },
    ];
    for (const data of bad) expect((await postProblem(sA, courseA, unit.id, data)).status, JSON.stringify(data).slice(0, 80)).toBe(400);
    expect((await postProblem(sA, courseA, unit.id, { difficulty: "high", bodyMd: "한".repeat(20_000), answerMd: "한".repeat(20_000) })).status).toBe(201); // 정확히 상한
    expect(await db.problem.count()).toBe(1);
  });

  it("수정: 본문·정답·해설·공개를 바꾸고, 난이도를 바꾸면 새 묶음의 맨 끝으로 간다", async () => {
    const unit = await makeUnit();
    const p = await makeProblem(unit.id, { difficulty: "low", published: false });
    await makeProblem(unit.id, { difficulty: "high", sort: 4 });
    const res = await patchProblem(sA, courseA, unit.id, p.id, { bodyMd: "새 본문", answerMd: "새 정답", published: true, difficulty: "high" });
    expect(res.status).toBe(200);
    expect((await body(res)).problem).toMatchObject({ bodyMd: "새 본문", answerMd: "새 정답", published: true, difficulty: "high", sort: 5 });
    expect((await patchProblem(sA, courseA, unit.id, p.id, {})).status).toBe(400);
    expect((await patchProblem(sA, courseA, unit.id, p.id, { bodyMd: " " })).status).toBe(400);
    expect((await patchProblem(sA, courseA, unit.id, crypto.randomUUID(), { published: true })).status).toBe(404);
  });

  it("순서 변경: 한 난이도 묶음의 모든 id를 새 순서로 보낸다", async () => {
    const unit = await makeUnit();
    const [p1, p2, p3] = [await makeProblem(unit.id, { sort: 1 }), await makeProblem(unit.id, { sort: 2 }), await makeProblem(unit.id, { sort: 3 })];
    const mid = await makeProblem(unit.id, { difficulty: "mid", sort: 1 });
    const put = (difficulty: string, ids: string[]) =>
      call(problemsOrderPut, "PUT", `${adminA}/units/${unit.id}/problems/order`, { as: sA, params: { courseId: courseA, unitId: unit.id }, body: { difficulty, ids } });
    expect((await put("low", [p3.id, p1.id, p2.id])).status).toBe(200);
    expect((await db.problem.findMany({ where: { unitId: unit.id, difficulty: "low" }, orderBy: { sort: "asc" } })).map((p) => p.id)).toEqual([p3.id, p1.id, p2.id]);
    expect((await put("low", [p1.id, p2.id])).status).toBe(409);
    expect((await put("low", [p1.id, p2.id, mid.id])).status).toBe(409); // 다른 난이도 문항은 섞을 수 없다
    expect((await put("easy", [])).status).toBe(400);
  });

  it("내 강좌 경로에 다른 강좌의 소단원·문항 id를 넣으면 404이고 아무것도 바뀌지 않는다", async () => {
    const mine = await makeUnit(courseA);
    const theirs = await makeUnit(courseB);
    const theirProblem = await makeProblem(theirs.id, { published: false });
    const before = await db.problem.findMany();
    expect((await listAdminProblems(sA, courseA, theirs.id)).status).toBe(404);
    expect((await postProblem(sA, courseA, theirs.id, { difficulty: "low", bodyMd: "x" })).status).toBe(404);
    expect((await patchProblem(sA, courseA, mine.id, theirProblem.id, { published: true })).status).toBe(404); // 소단원은 내 것, 문항은 남의 것
    expect((await patchProblem(sA, courseA, theirs.id, theirProblem.id, { published: true })).status).toBe(404);
    expect((await deleteProblem(sA, courseA, theirs.id, theirProblem.id)).status).toBe(404);
    expect((await patchUnit(sA, courseA, theirs.id, { title: "x" })).status).toBe(404);
    expect((await deleteUnit(sA, courseA, theirs.id)).status).toBe(404);
    expect(await db.problem.findMany()).toEqual(before);
  });

  it("삭제: audit에는 문항 id만 남는다", async () => {
    const unit = await makeUnit();
    const p = await makeProblem(unit.id);
    const res = await deleteProblem(sA, courseA, unit.id, p.id);
    expect(res.status).toBe(204);
    expect(await db.problem.count()).toBe(0);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "problem.delete" } });
    expect(audit).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: courseA, target: p.id, meta: null });
  });
});

// ---- 그림: 업로드·참조 ----
describe("문항 그림: 업로드와 참조 계산", () => {
  it("업로드 응답은 blobId와 삽입할 마크다운이고, 응답에 CSP가 정확히 하나(API_CSP) 있다", async () => {
    const res = await uploadImage(sA, courseA, "그림.png", fixture("sample.png"));
    expect(res.status).toBe(201);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { blobId, markdown } = await body(res);
    expect(markdown).toBe(`![그림](blob:${blobId})`);
    expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blobId } })).toMatchObject({ mime: "image/png", createdByTeacherId: world.teacherA.id });
  });

  it("png·jpg·webp만 받는다: pdf·docx는 415(본문을 읽기 전), 위장 파일도 415, 5MiB 초과는 413. 거부된 응답에도 CSP가 하나 있다", async () => {
    for (const name of ["sample.jpg", "sample.webp"]) expect((await uploadImage(sA, courseA, name, fixture(name))).status, name).toBe(201);
    const pdf = await uploadImage(sA, courseA, "sample.pdf", fixture("sample.pdf"));
    expect(pdf.status).toBe(415);
    expect(pdf.headers.get("content-security-policy")).toBe(API_CSP);
    expect((await uploadImage(sA, courseA, "sample.docx", fixture("sample.docx"))).status).toBe(415);
    expect((await uploadImage(sA, courseA, "text-as.png", fixture("text-as.png"))).status).toBe(415);
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    fixture("sample.png").copy(big);
    const over = await uploadImage(sA, courseA, "big.png", big);
    expect(over.status).toBe(413);
    expect(over.headers.get("content-security-policy")).toBe(API_CSP);
    expect(await db.fileBlob.count()).toBe(2);
  });

  it("업로드 권한: 무세션 401, 학생 403, 남의 강좌 403(소유 교사 양성 대조 포함), 다른 사이트의 요청 403. 모든 오류 응답에 CSP 하나", async () => {
    const res401 = await uploadImage(undefined, courseA, "a.png", fixture("sample.png"));
    expect(res401.status).toBe(401);
    expect(res401.headers.get("content-security-policy")).toBe(API_CSP);
    const res403 = await uploadImage(stA, courseA, "a.png", fixture("sample.png"));
    expect(res403.status).toBe(403);
    expect(res403.headers.get("content-security-policy")).toBe(API_CSP);
    expect((await uploadImage(sA, courseA, null, fixture("sample.png"))).status).toBe(400);
    await expectOtherTeacherForbidden(
      [{ name: "POST problem-images", handler: problemImagePost, method: "POST", path: `${adminA}/problem-images`, params: { courseId: courseA }, query: "?name=a.png", body: {} }],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    const cross = await call(problemImagePost, "POST", `${adminA}/problem-images`, {
      as: sA,
      params: { courseId: courseA },
      query: "?name=a.png",
      raw: fixture("sample.png") as BodyInit,
      type: "application/octet-stream",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(cross.status).toBe(403);
    expect(await db.fileBlob.count({ where: { createdByTeacherId: world.teacherB.id } })).toBe(0);
  });

  it("저장하면 problem_images가 (문항, blob, 필드)로 계산된다. 코드·수식 안의 blob:은 참조가 아니다", async () => {
    const unit = await makeUnit();
    const [one, two] = [await uploadOk("sample.png"), await uploadOk("sample.jpg")];
    const res = await postProblem(sA, courseA, unit.id, {
      difficulty: "low",
      bodyMd: `${one.markdown}\n\n\`${two.markdown}\``,
      answerMd: one.markdown,
      solutionMd: `${two.markdown}`,
    });
    expect(res.status).toBe(201);
    const id = (await body(res)).problem.id;
    const rows = await db.problemImage.findMany({ where: { problemId: id } });
    expect(rows.map((r) => `${r.field}:${r.blobId}`).sort()).toEqual([`body:${one.blobId}`, `answer:${one.blobId}`, `solution:${two.blobId}`].sort());
  });

  it("그 문항 필드에 등록된 그림만 교사용 주소로 렌더된다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    const created = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown, answerMd: "정답" }))).problem;
    expect(created.bodyHtml).toBe(`<p><img src="/api/admin/problems/${created.id}/images/${img.blobId}" alt="그림"></p>`);
  });

  it("거부(400): 없는 blob, 형식이 틀린 id, pdf blob, 남이 올렸고 아직 참조되지 않은 blob. 문항도 참조도 남지 않는다", async () => {
    const unit = await makeUnit();
    const pdf = await db.fileBlob.create({ data: { storageKey: "ab/ab000000-0000-4000-8000-000000000000", originalName: "x.pdf", mime: "application/pdf", size: 5, sha256: "0".repeat(64), createdByTeacherId: world.teacherA.id } });
    const others = await uploadOk("sample.png", sB, courseB); // 교사 B가 올렸고 어디에서도 참조되지 않음
    for (const ref of [`blob:${crypto.randomUUID()}`, `blob:${pdf.id}`, `blob:${others.blobId}`]) {
      const res = await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: `![a](${ref})` });
      expect(res.status, ref).toBe(400);
      expect(await errorCode(res)).toBe("invalid_image");
    }
    expect(await db.problem.count()).toBe(0);
    expect(await db.problemImage.count()).toBe(0);
  });

  it("남이 올렸어도 이미 참조 중인 이미지는 참조할 수 있다(라이브러리 읽기). 수정 때도 같은 검사다", async () => {
    const unitA = await makeUnit(courseA);
    const unitB = await makeUnit(courseB);
    const shared = await uploadOk("sample.png", sB, courseB);
    expect((await postProblem(sA, courseA, unitA.id, { difficulty: "low", bodyMd: `![a](blob:${shared.blobId})` })).status).toBe(400); // 아직 참조 전
    expect((await postProblem(sB, courseB, unitB.id, { difficulty: "low", bodyMd: shared.markdown })).status).toBe(201); // B가 참조 → 라이브러리 대상
    expect((await postProblem(sA, courseA, unitA.id, { difficulty: "low", bodyMd: `![a](blob:${shared.blobId})` })).status).toBe(201);
    const p = await makeProblem(unitA.id);
    const fresh = await uploadOk("sample.jpg", sB, courseB);
    expect((await patchProblem(sA, courseA, unitA.id, p.id, { bodyMd: `![a](blob:${fresh.blobId})` })).status).toBe(400);
    expect(await db.problemImage.count({ where: { problemId: p.id } })).toBe(0);
  });

  it("참조를 빼면 problem_images가 줄고, 마지막 참조였던 blob은 행과 파일이 지워진다. 다른 필드로 옮기면 남는다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    const blob = await db.fileBlob.findUniqueOrThrow({ where: { id: img.blobId } });
    const p = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown }))).problem;
    expect(existsSync(pathForKey(blob.storageKey))).toBe(true);

    // 본문에서 해설로 옮김: 새 참조를 먼저 넣고 뺀 참조를 지우므로 blob은 살아 있다
    expect((await patchProblem(sA, courseA, unit.id, p.id, { bodyMd: "그림 없음", solutionMd: img.markdown })).status).toBe(200);
    expect((await db.problemImage.findMany({ where: { problemId: p.id } })).map((r) => r.field)).toEqual(["solution"]);
    expect(await db.fileBlob.count({ where: { id: img.blobId } })).toBe(1);
    expect(existsSync(pathForKey(blob.storageKey))).toBe(true);

    // 해설에서도 뺌: 마지막 참조라 blob 행이 지워지고 커밋 뒤 파일도 지워진다
    expect((await patchProblem(sA, courseA, unit.id, p.id, { solutionMd: "" })).status).toBe(200);
    expect(await db.problemImage.count({ where: { problemId: p.id } })).toBe(0);
    expect(await db.fileBlob.count({ where: { id: img.blobId } })).toBe(0);
    expect(existsSync(pathForKey(blob.storageKey))).toBe(false);
  });

  it("다른 문항도 참조 중이면 한 문항이 참조를 빼도 blob은 남는다. 문항을 지우면 마지막 참조일 때 blob이 지워진다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    const blob = await db.fileBlob.findUniqueOrThrow({ where: { id: img.blobId } });
    const p1 = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown }))).problem;
    const p2 = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "mid", bodyMd: img.markdown }))).problem;
    await patchProblem(sA, courseA, unit.id, p1.id, { bodyMd: "그림 없음" });
    expect(await db.fileBlob.count({ where: { id: img.blobId } })).toBe(1);
    expect((await deleteProblem(sA, courseA, unit.id, p2.id)).status).toBe(204);
    expect(await db.fileBlob.count({ where: { id: img.blobId } })).toBe(0);
    expect(existsSync(pathForKey(blob.storageKey))).toBe(false);
  });

  it("참조를 넣는 순간 blob이 지워지면(FK 위반) 409이고 문항도 참조 행도 남지 않는다 - 결정적 순서로 겹친다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    // 지우는 쪽: blob 행을 지우고 커밋하지 않은 채 붙잡는다.
    let deleted!: () => void;
    const deletedStatement = new Promise<void>((resolve) => (deleted = resolve));
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => (commit = resolve));
    const deleting = db.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM file_blobs WHERE id = ${img.blobId}::uuid`;
      deleted();
      await gate;
    });
    await deletedStatement;
    // 저장하는 쪽: blob이 있는 것으로 읽고(검사 통과) 참조 행을 넣다가 FK 검사가 지우는 쪽의 잠금에 막혀 기다린다.
    const saving = postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown });
    for (let i = 0; ; i++) {
      const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      if (waiting > 0n) break;
      expect(i, "저장 요청이 지우는 쪽의 잠금을 기다리지 않았다").toBeLessThan(200);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    commit();
    await deleting;
    const res = await saving;
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("conflict");
    expect(await db.problem.count()).toBe(0);
    expect(await db.problemImage.count()).toBe(0);
  });

  it("24시간이 지나 이미 정리된 blob을 참조해 저장하면 400이다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    await db.fileBlob.delete({ where: { id: img.blobId } }); // worker의 고아 정리와 같은 결과
    const res = await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown });
    expect(res.status).toBe(400);
  });
});

// ---- 학생 읽기 ----
describe("학생: 소단원·문항 목록은 공개분의 본문만", () => {
  it("소단원 목록: 공개 문항이 있는 소단원만, 난이도별 공개 문항 수와 함께(해설 공개 설정은 없다)", async () => {
    const shown = await makeUnit(courseA, 1);
    const hidden = await makeUnit(courseA, 2); // 비공개 문항만
    await makeUnit(courseA, 3); // 문항 없음
    await makeProblem(shown.id, { difficulty: "low" });
    await makeProblem(shown.id, { difficulty: "low" });
    await makeProblem(shown.id, { difficulty: "high" });
    await makeProblem(shown.id, { difficulty: "mid", published: false });
    await makeProblem(hidden.id, { published: false });
    await makeUnit(courseB).then((u) => makeProblem(u.id)); // 다른 강좌
    const res = await studentUnits(stA, courseA);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { units } = await body(res);
    expect(units).toEqual([{ id: shown.id, chapter: "1. 수와 식", section: "1-1", title: "소단원 1", sort: 1, problemCounts: { low: 2, mid: 0, high: 1 } }]);
  });

  it("문항 목록: 공개 문항의 본문 HTML만. 정답·해설·마크다운 원문·공개 여부 필드가 응답 어디에도 없다", async () => {
    const unit = await makeUnit();
    await makeProblem(unit.id, { difficulty: "low", sort: 2, bodyMd: "둘째 $x$", answerMd: "비밀정답", solutionMd: "비밀해설" });
    await makeProblem(unit.id, { difficulty: "low", sort: 1, bodyMd: "첫째", answerMd: "비밀정답", solutionMd: "비밀해설" });
    await makeProblem(unit.id, { difficulty: "mid", bodyMd: "중간", answerMd: "비밀정답" });
    await makeProblem(unit.id, { difficulty: "low", bodyMd: "미공개 본문", published: false });
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true } }); // 해설 공개여도 목록에는 본문만
    const res = await studentProblems(stA, courseA, unit.id);
    expect(res.status).toBe(200);
    const text = JSON.stringify(await body(res));
    expect(text).not.toMatch(/비밀정답|비밀해설|미공개 본문|answer|solution|bodyMd|published/i);
    const { problems } = JSON.parse(text) as { problems: Json[] };
    expect(problems.map((p) => [p.difficulty, p.sort, Object.keys(p).sort().join()])).toEqual([
      ["low", 1, "bodyHtml,difficulty,id,sort"],
      ["low", 2, "bodyHtml,difficulty,id,sort"],
      ["mid", 0, "bodyHtml,difficulty,id,sort"],
    ]);
    expect(problems[1].bodyHtml).toContain('class="katex"');
  });

  it("?difficulty=로 좁히고, 값이 틀리면 400", async () => {
    const unit = await makeUnit();
    await makeProblem(unit.id, { difficulty: "low" });
    await makeProblem(unit.id, { difficulty: "high" });
    expect(((await body(await studentProblems(stA, courseA, unit.id, "?difficulty=high"))).problems as Json[]).map((p) => p.difficulty)).toEqual(["high"]);
    expect((await studentProblems(stA, courseA, unit.id, "?difficulty=easy")).status).toBe(400);
  });

  it("타 강좌·없는 소단원·형식 오류는 403이고, 무세션 401, 교사 세션 403, 비활성 학생 403", async () => {
    const mine = await makeUnit(courseA);
    const theirs = await makeUnit(courseB);
    await makeProblem(theirs.id);
    expect((await studentProblems(stA, courseB, theirs.id)).status).toBe(403); // 남의 강좌 URL
    expect((await studentProblems(stA, courseA, theirs.id)).status).toBe(403); // 내 강좌 URL + 남의 소단원
    expect((await studentProblems(stA, courseA, crypto.randomUUID())).status).toBe(403);
    expect((await studentProblems(stA, courseA, "nope")).status).toBe(403);
    expect((await studentUnits(stA, courseB)).status).toBe(403);
    expect((await studentProblems(stB, courseB, theirs.id)).status).toBe(200); // 대조
    expect((await studentProblems(undefined, courseA, mine.id)).status).toBe(401);
    expect((await studentProblems(sA, courseA, mine.id)).status).toBe(403);
    const inactive = (await createSession({ studentId: world.inactiveA.id })).token;
    expect((await studentProblems(inactive, courseA, mine.id)).status).toBe(403);
    expect((await studentUnits(undefined, courseA)).status).toBe(401);
  });
});

describe("학생: 문항 읽기는 아무것도 남기지 않는다 (ADR 0029)", () => {
  // 세션의 last_seen_at만 읽기에도 갱신된다(dbSnapshot이 그 열을 뺀다). 그 밖의 어떤 표·행도 늘거나 바뀌면 안 된다.
  it("소단원·문항·정답·그림 GET 앞뒤의 DB가 같다", async () => {
    const unit = await makeUnit();
    const img = await uploadOk();
    const p = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: img.markdown, answerMd: "정답", published: true }))).problem;
    const before = await dbSnapshot();
    expect((await studentUnits(stA, courseA)).status).toBe(200);
    expect((await studentProblems(stA, courseA, unit.id)).status).toBe(200);
    expect((await studentAnswer(stA, courseA, p.id)).status).toBe(200);
    expect((await studentImage(stA, courseA, p.id, img.blobId)).status).toBe(200);
    expect(await dbSnapshot()).toBe(before);
  });
});

describe("학생: 정답·해설(answer)은 해설이 공개된 난이도에서만 해설 필드가 있다", () => {
  const seed = async () => {
    const unit = await makeUnit();
    const low = await makeProblem(unit.id, { difficulty: "low", answerMd: "정답 **하**", solutionMd: "해설 하" });
    const high = await makeProblem(unit.id, { difficulty: "high", answerMd: "정답 상", solutionMd: "해설 상" });
    return { unit, low, high };
  };

  it("해설 비공개: 응답 JSON에 solutionHtml 필드 자체가 없고 해설 글자도 없다", async () => {
    const { low } = await seed();
    const res = await studentAnswer(stA, courseA, low.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = await body(res);
    expect(data).toEqual({ answerHtml: "<p>정답 <strong>하</strong></p>" });
    expect("solutionHtml" in data).toBe(false);
    expect(JSON.stringify(data)).not.toContain("해설");
  });

  it("난이도별로 따로 켜진다: 하만 켜면 하 문항만 해설이 나온다. 끄면 다시 사라진다", async () => {
    const { unit, low, high } = await seed();
    expect((await patchUnit(sA, courseA, unit.id, { solutionVisibleLow: true })).status).toBe(200);
    expect(await body(await studentAnswer(stA, courseA, low.id))).toEqual({ answerHtml: "<p>정답 <strong>하</strong></p>", solutionHtml: "<p>해설 하</p>" });
    expect(await body(await studentAnswer(stA, courseA, high.id))).toEqual({ answerHtml: "<p>정답 상</p>" });
    await patchUnit(sA, courseA, unit.id, { solutionVisibleLow: false });
    expect("solutionHtml" in (await body(await studentAnswer(stA, courseA, low.id)))).toBe(false);
  });

  it("해설이 공개인데 해설이 비어 있으면 빈 문자열 필드다", async () => {
    const unit = await makeUnit();
    const p = await makeProblem(unit.id, { solutionMd: "" });
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true } });
    expect(await body(await studentAnswer(stA, courseA, p.id))).toEqual({ answerHtml: "", solutionHtml: "" });
  });

  it("미공개 문항·타 강좌 문항·없는 id·형식 오류는 같은 403", async () => {
    const unit = await makeUnit();
    const hidden = await makeProblem(unit.id, { published: false, answerMd: "x" });
    const theirs = await makeProblem((await makeUnit(courseB)).id, { answerMd: "x" });
    for (const [as, courseId, id] of [[stA, courseA, hidden.id], [stA, courseA, theirs.id], [stA, courseB, theirs.id], [stA, courseA, crypto.randomUUID()], [stA, courseA, "nope"]] as const) {
      const res = await studentAnswer(as, courseId, id);
      expect(res.status, id).toBe(403);
      expect(await errorCode(res)).toBe("forbidden");
    }
    expect((await studentAnswer(undefined, courseA, hidden.id)).status).toBe(401);
    expect((await studentAnswer(sA, courseA, hidden.id)).status).toBe(403);
  });

  it("정답의 그림은 정답 렌더에, 해설의 그림은 해설이 공개될 때만 해설 렌더에 들어간다", async () => {
    const unit = await makeUnit();
    const [a, s] = [await uploadOk("sample.png"), await uploadOk("sample.jpg")];
    const p = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: "b", answerMd: a.markdown, solutionMd: s.markdown, published: true }))).problem;
    const closed = await body(await studentAnswer(stA, courseA, p.id));
    expect(closed.answerHtml).toContain(`/api/courses/${courseA}/problems/${p.id}/images/${a.blobId}`);
    expect(JSON.stringify(closed)).not.toContain(s.blobId);
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true } });
    expect((await body(await studentAnswer(stA, courseA, p.id))).solutionHtml).toContain(`/api/courses/${courseA}/problems/${p.id}/images/${s.blobId}`);
  });
});

// ---- 그림 읽기 ----
describe("문항 그림 읽기: problem_images 조인으로 권한을 정한다", () => {
  /** 본문(b)·정답(a)·해설(s)에 그림이 하나씩 있는 공개 문항 */
  async function seedImages() {
    const unit = await makeUnit();
    const [b, a, s] = [await uploadOk("sample.png"), await uploadOk("sample.jpg"), await uploadOk("sample.webp")];
    const p = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "mid", bodyMd: b.markdown, answerMd: a.markdown, solutionMd: s.markdown, published: true }))).problem;
    return { unit, p, b: b.blobId, a: a.blobId, s: s.blobId };
  }

  it("본문·정답 그림은 200이고 FILE_CSP 하나·nosniff·서버가 판정한 Content-Type·바이트 일치", async () => {
    const { p, b, a } = await seedImages();
    const res = await studentImage(stA, courseA, p.id, b);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private");
    expect(Buffer.from(await res.arrayBuffer()).equals(fixture("sample.png"))).toBe(true);
    expect((await studentImage(stA, courseA, p.id, a)).status).toBe(200);
  });

  it("해설 그림은 그 난이도의 해설이 공개된 뒤에만 200, 그 전에는 403(다른 난이도 공개로는 열리지 않는다)", async () => {
    const { unit, p, s } = await seedImages(); // 문항은 mid
    expect((await studentImage(stA, courseA, p.id, s)).status).toBe(403);
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true, solutionVisibleHigh: true } });
    expect((await studentImage(stA, courseA, p.id, s)).status).toBe(403);
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleMid: true } });
    expect((await studentImage(stA, courseA, p.id, s)).status).toBe(200);
  });

  it("다른 문항의 blob id를 적어 넣으면 403이다(같은 강좌의 공개 문항이어도)", async () => {
    const { p, b } = await seedImages();
    const other = await seedImages();
    expect((await studentImage(stA, courseA, p.id, other.b)).status).toBe(403);
    expect((await studentImage(stA, courseA, other.p.id, b)).status).toBe(403);
    expect((await studentImage(stA, courseA, p.id, b)).status).toBe(200); // 대조
  });

  it("오류 응답(403·401·없는 id·형식 오류)에도 CSP가 정확히 하나(API_CSP)다", async () => {
    const { p, b, s } = await seedImages();
    const hiddenSolution = await studentImage(stA, courseA, p.id, s);
    expect(hiddenSolution.status).toBe(403);
    expect(hiddenSolution.headers.get("content-security-policy")).toBe(API_CSP);
    for (const res of [
      await studentImage(undefined, courseA, p.id, b),
      await studentImage(sA, courseA, p.id, b),
      await studentImage(stA, courseA, p.id, crypto.randomUUID()),
      await studentImage(stA, courseA, "nope", "nope"),
    ]) expect(res.headers.get("content-security-policy"), String(res.status)).toBe(API_CSP);
    await db.problem.update({ where: { id: p.id }, data: { published: false } });
    const unpublished = await studentImage(stA, courseA, p.id, b);
    expect(unpublished.status).toBe(403);
    expect(unpublished.headers.get("content-security-policy")).toBe(API_CSP);
  });

  it("미공개 문항·타 강좌·무세션·교사 세션·비활성 학생", async () => {
    const { p, b } = await seedImages();
    expect((await studentImage(stB, courseB, p.id, b)).status).toBe(403); // 다른 강좌 학생이 자기 강좌 URL로
    expect((await studentImage(stB, courseA, p.id, b)).status).toBe(403); // 남의 강좌 URL
    expect((await studentImage(undefined, courseA, p.id, b)).status).toBe(401);
    expect((await studentImage(sA, courseA, p.id, b)).status).toBe(403);
    const inactive = (await createSession({ studentId: world.inactiveA.id })).token;
    expect((await studentImage(inactive, courseA, p.id, b)).status).toBe(403);
    await db.problem.update({ where: { id: p.id }, data: { published: false } });
    expect((await studentImage(stA, courseA, p.id, b)).status).toBe(403);
  });

  it("Range 요청도 같은 조건과 FILE_CSP로 206이다", async () => {
    const { p, b } = await seedImages();
    const res = await call(studentImageGet, "GET", `/api/courses/${courseA}/problems/${p.id}/images/${b}`, {
      as: stA,
      params: { courseId: courseA, problemId: p.id, blobId: b },
      headers: { range: "bytes=0-3" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
  });

  it("교사: 어느 교사의 문항 그림이든 읽고(공유 라이브러리), 해설 그림과 미공개 문항 그림도 읽는다. 참조가 없으면 404", async () => {
    const { p, s } = await seedImages();
    await db.problem.update({ where: { id: p.id }, data: { published: false } });
    const res = await adminImage(sB, p.id, s);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await adminImage(sA, p.id, crypto.randomUUID())).status).toBe(404);
    expect((await adminImage(sA, "nope", "nope")).status).toBe(404);
    const notFound = await adminImage(sA, crypto.randomUUID(), s);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("content-security-policy")).toBe(API_CSP);
    expect((await adminImage(undefined, p.id, s)).status).toBe(401);
    expect((await adminImage(stA, p.id, s)).status).toBe(403);
  });

  it("교사 문항 목록의 HTML은 교사용 그림 주소를 쓰고 그 주소가 실제로 열린다", async () => {
    const { unit, p, b } = await seedImages();
    const listed = (await body(await listAdminProblems(sA, courseA, unit.id))).problems[0];
    expect(listed.bodyHtml).toContain(`/api/admin/problems/${p.id}/images/${b}`);
    expect((await adminImage(sA, p.id, b)).status).toBe(200);
  });
});

// ---- 편집기: 미리보기·목록 요약 (#52) ----
const preview = (as: string | undefined, courseId: string, data: unknown) =>
  call(previewPost, "POST", `/api/admin/courses/${courseId}/problems/preview`, { as, params: { courseId }, body: data });
const previewImage = (as: string | undefined, courseId: string, blob: string | null) =>
  call(problemImageGet, "GET", `/api/admin/courses/${courseId}/problem-images`, { as, params: { courseId }, query: blob === null ? "" : `?blob=${blob}` });

describe("문항 미리보기: 저장 없이 서버 렌더러로 (#52)", () => {
  it("저장된 문항과 같은 렌더 결과를 주고 DB는 바뀌지 않는다", async () => {
    const unit = await makeUnit();
    const md = { bodyMd: "**굵게** $x^2$", answerMd: "정답 $$y$$", solutionMd: "| a | b |\n|---|---|\n| 1 | 2 |" };
    const saved = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", ...md }))).problem;
    const before = await Promise.all([db.problem.count(), db.problemImage.count(), db.fileBlob.count(), db.auditLog.count()]);
    const res = await preview(sA, courseA, md);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await body(res)).toEqual({ bodyHtml: saved.bodyHtml, answerHtml: saved.answerHtml, solutionHtml: saved.solutionHtml });
    expect(saved.bodyHtml).toContain('class="katex"');
    expect(await Promise.all([db.problem.count(), db.problemImage.count(), db.fileBlob.count(), db.auditLog.count()])).toEqual(before);
  });

  it("편집 중이므로 본문이 비어 있거나 키가 빠져도 200이다. 모르는 키는 400", async () => {
    expect((await body(await preview(sA, courseA, {}))).bodyHtml).toBe("");
    expect((await body(await preview(sA, courseA, { bodyMd: "", answerMd: "답" }))).answerHtml).toContain("답");
    expect((await preview(sA, courseA, { bodyMd: "x", difficulty: "low" })).status).toBe(400);
  });

  it("저장과 같은 입력 검사: 20,000자 초과·NUL·문자열이 아닌 값은 400", async () => {
    expect((await preview(sA, courseA, { bodyMd: "가".repeat(20_001) })).status).toBe(400);
    expect((await preview(sA, courseA, { bodyMd: "가".repeat(20_000) })).status).toBe(200);
    expect((await preview(sA, courseA, { solutionMd: "a\u0000b" })).status).toBe(400);
    expect((await preview(sA, courseA, { answerMd: 3 })).status).toBe(400);
  });

  it.each([
    ["인용 중첩", `${">".repeat(MARKDOWN_LIMITS.maxDepth + 1)} x`, "markdown_too_deep"],
    ["수식 합계", Array.from({ length: 4 }, () => `$${"x".repeat(900)}$`).join("\n\n"), "markdown_math_too_long"],
    ["매크로 정의", "$\\def\\a{x}\\a$", "markdown_math_macro"],
  ])("저장과 같은 비용 상한: %s는 400과 같은 오류 코드·필드 이름이 든 안내", async (_label, md, code) => {
    for (const [field, label] of [["bodyMd", "문항 본문"], ["answerMd", "정답"], ["solutionMd", "해설"]] as const) {
      const res = await preview(sA, courseA, { [field]: md });
      expect(res.status, field).toBe(400);
      const error = (await body(res)).error;
      expect(error.code).toBe(code);
      expect(error.message).toContain(label);
    }
  });

  it("아직 저장하지 않은 내 그림은 미리보기 그림 주소로 나가고, 그 주소가 열린다(바이트·FILE_CSP·nosniff)", async () => {
    const image = await uploadOk("sample.png");
    const res = await body(await preview(sA, courseA, { bodyMd: image.markdown, answerMd: image.markdown }));
    const src = `/api/admin/courses/${courseA}/problem-images?blob=${image.blobId}`;
    expect(res.bodyHtml).toContain(`src="${src}"`);
    expect(res.answerHtml).toContain(`src="${src}"`);
    expect(res.solutionHtml).toBe("");
    const read = await previewImage(sA, courseA, image.blobId);
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(read.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await read.arrayBuffer()).equals(fixture("sample.png"))).toBe(true);
    expect((await db.fileBlob.findUniqueOrThrow({ where: { id: image.blobId } })).createdByTeacherId).toBe(world.teacherA.id); // 미리보기는 참조를 만들지 않는다
    expect(await db.problemImage.count()).toBe(0);
  });

  it("그림 조건은 저장과 같다: 남이 올리고 아직 참조되지 않은 blob·없는 blob·pdf는 400(invalid_image), 이미 참조 중인 남의 그림은 된다", async () => {
    const pdf = await db.fileBlob.create({ data: { storageKey: "ab/ab000000-0000-4000-8000-000000000001", originalName: "x.pdf", mime: "application/pdf", size: 5, sha256: "0".repeat(64), createdByTeacherId: world.teacherA.id } });
    const others = await uploadOk("sample.png", sB, courseB);
    for (const id of [crypto.randomUUID(), pdf.id, others.blobId]) {
      const res = await preview(sA, courseA, { bodyMd: `![a](blob:${id})` });
      expect(res.status, id).toBe(400);
      expect(await errorCode(res)).toBe("invalid_image");
    }
    const unitB = await makeUnit(courseB);
    expect((await postProblem(sB, courseB, unitB.id, { difficulty: "low", bodyMd: others.markdown })).status).toBe(201); // B가 참조 → 라이브러리로 읽을 수 있다
    expect((await body(await preview(sA, courseA, { bodyMd: others.markdown }))).bodyHtml).toContain(`blob=${others.blobId}`);
    expect((await previewImage(sA, courseA, others.blobId)).status).toBe(200);
  });

  it("미리보기 그림 읽기는 접근을 넓히지 않는다: 남의 미첨부 업로드·pdf·없는 id·형식 오류·blob 없음은 404, 무세션 401, 학생 403", async () => {
    const mine = await uploadOk("sample.png");
    const others = await uploadOk("sample.jpg", sB, courseB); // B가 올렸고 아직 참조되지 않음
    const pdf = await db.fileBlob.create({ data: { storageKey: "ab/ab000000-0000-4000-8000-000000000002", originalName: "x.pdf", mime: "application/pdf", size: 5, sha256: "0".repeat(64), createdByTeacherId: world.teacherA.id } });
    for (const blob of [others.blobId, pdf.id, crypto.randomUUID(), "not-a-uuid", null]) {
      const res = await previewImage(sA, courseA, blob);
      expect(res.status, String(blob)).toBe(404);
      expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    }
    expect((await previewImage(undefined, courseA, mine.blobId)).status).toBe(401);
    expect((await previewImage(stA, courseA, mine.blobId)).status).toBe(403);
    expect((await previewImage(sB, courseA, mine.blobId)).status).toBe(403); // 내 그림이어도 남의 강좌 경로로는 열리지 않는다
    expect((await previewImage(sB, courseB, mine.blobId)).status).toBe(404); // 내 강좌 경로여도 남의 미첨부 업로드는 404
  });

  it("교사당 동시에 1건: 처리 중에 온 같은 교사의 요청은 429(Retry-After), 다른 교사는 막지 않고, 끝나면(오류로 끝나도) 풀린다", async () => {
    const md = { body: "$x^2$", answer: "", solution: "" };
    const first = previewProblem(world.teacherA.id, courseA, md);
    const second = previewProblem(world.teacherA.id, courseA, md);
    const other = previewProblem(world.teacherB.id, courseB, md);
    await expect(second).rejects.toMatchObject({ status: 429, code: "preview_busy", headers: { "Retry-After": "1" } });
    expect((await first).bodyHtml).toContain("katex");
    expect((await other).bodyHtml).toContain("katex");
    expect((await previewProblem(world.teacherA.id, courseA, md)).bodyHtml).toContain("katex"); // 성공 뒤 풀렸다
    await expect(previewProblem(world.teacherA.id, courseA, { ...md, body: "$\\def\\a{x}\\a$" })).rejects.toMatchObject({ status: 400 }); // 검사 오류로 끝나도
    await expect(previewProblem(world.teacherA.id, courseB, md)).rejects.toMatchObject({ status: 403 }); // 남의 강좌로 끝나도
    expect((await previewProblem(world.teacherA.id, courseA, md)).bodyHtml).toContain("katex");
  });

  it("권한: 무세션 401, 학생·임시 비밀번호 교체 전 교사 403, 남의 강좌 403, 다른 사이트의 요청 403", async () => {
    expect((await preview(undefined, courseA, { bodyMd: "x" })).status).toBe(401);
    expect((await preview(stA, courseA, { bodyMd: "x" })).status).toBe(403);
    await whilePasswordChangePending(world.teacherA.id, async () => {
      expect((await preview(sA, courseA, { bodyMd: "x" })).status).toBe(403);
    });
    expect((await preview(sB, courseA, { bodyMd: "x" })).status).toBe(403);
    const cross = await call(previewPost, "POST", `${adminA}/problems/preview`, { as: sA, params: { courseId: courseA }, origin: "https://evil.example", body: { bodyMd: "x" } });
    expect(cross.status).toBe(403);
    expect((await call(previewPost, "POST", `${adminA}/problems/preview`, { as: sA, params: { courseId: courseA }, type: "text/plain", raw: "{}" })).status).toBe(415);
  });
});

describe("편집기 화면의 읽기: 문항 한 개와 목록 요약 (#52)", () => {
  it("목록 요약은 렌더하지 않고 번호·난이도·공개·앞 80자만 준다(그림 문법은 [그림])", async () => {
    const unit = await makeUnit();
    const long = "가".repeat(100);
    await makeProblem(unit.id, { difficulty: "mid", sort: 1, bodyMd: `첫째\n\n  $x^2$ ![설명](blob:${crypto.randomUUID()})`, published: false });
    await makeProblem(unit.id, { difficulty: "low", sort: 1, bodyMd: long });
    const list = await listProblemSummaries(world.teacherA.id, courseA, unit.id);
    expect(list.map((p) => [p.difficulty, p.sort, p.published])).toEqual([["low", 1, true], ["mid", 1, false]]);
    expect(list[0].excerpt).toBe(`${"가".repeat(80)}…`);
    expect(list[1].excerpt).toBe("첫째 $x^2$ [그림]"); // 마크다운 원문 그대로의 글자(HTML이 아니다)
    expect(JSON.stringify(list)).not.toContain("katex");
    await makeProblem(unit.id, { difficulty: "high", sort: 1, bodyMd: `${"나".repeat(1_100)}![뒤](blob:${crypto.randomUUID()})` }); // 앞 1,000자만 본다
    const tail = (await listProblemSummaries(world.teacherA.id, courseA, unit.id)).find((p) => p.difficulty === "high")!;
    expect(tail.excerpt).toBe(`${"나".repeat(80)}…`);
  });

  it("남의 강좌는 403, 내 강좌의 남의 소단원·문항 id는 404", async () => {
    const unitA = await makeUnit(courseA);
    const unitB = await makeUnit(courseB);
    const pA = await makeProblem(unitA.id);
    await expect(listProblemSummaries(world.teacherB.id, courseA, unitA.id)).rejects.toMatchObject({ status: 403 });
    await expect(getProblem(world.teacherB.id, courseA, unitA.id, pA.id)).rejects.toMatchObject({ status: 403 });
    await expect(listProblemSummaries(world.teacherA.id, courseA, unitB.id)).rejects.toMatchObject({ status: 404 });
    await expect(getProblem(world.teacherA.id, courseA, unitB.id, pA.id)).rejects.toMatchObject({ status: 404 });
    await expect(getProblem(world.teacherA.id, courseA, unitA.id, crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
    expect((await getProblem(world.teacherA.id, courseA, unitA.id, pA.id)).bodyMd).toBe("본문");
  });
});

// ---- 교사 간 격리 ----
describe("교사 간 격리: 교사 B는 교사 A의 소단원·문항을 읽지도 고치지도 못한다(수정·삭제 403)", () => {
  it("교사 A의 강좌 경로로 부르는 모든 admin 라우트는 403이고 DB가 그대로다(소유 교사는 403이 아니다)", async () => {
    const unit = await makeUnit();
    const p = await makeProblem(unit.id, { published: false });
    const route = (name: string, handler: never, method: string, path: string, params: Record<string, string>, data?: unknown, query?: string) => ({
      name,
      handler,
      method,
      path,
      params: { courseId: courseA, ...params },
      body: data ?? {},
      query,
    });
    await expectOtherTeacherForbidden(
      [
        route("GET units", adminUnitsGet as never, "GET", `${adminA}/units`, {}),
        route("POST units", adminUnitsPost as never, "POST", `${adminA}/units`, {}, { chapter: "c", section: "1", title: "t" }),
        route("PUT units/order", unitsOrderPut as never, "PUT", `${adminA}/units/order`, {}, { ids: [unit.id] }),
        route("PATCH unit", unitPatch as never, "PATCH", `${adminA}/units/${unit.id}`, { unitId: unit.id }, { title: "해킹" }),
        route("GET problems", adminProblemsGet as never, "GET", `${adminA}/units/${unit.id}/problems`, { unitId: unit.id }),
        route("POST problems", adminProblemsPost as never, "POST", `${adminA}/units/${unit.id}/problems`, { unitId: unit.id }, { difficulty: "low", bodyMd: "해킹" }),
        route("PUT problems/order", problemsOrderPut as never, "PUT", `${adminA}/units/${unit.id}/problems/order`, { unitId: unit.id }, { difficulty: "low", ids: [p.id] }),
        route("PATCH problem", problemPatch as never, "PATCH", `${adminA}/units/${unit.id}/problems/${p.id}`, { unitId: unit.id, problemId: p.id }, { published: true, bodyMd: "해킹" }),
        route("DELETE problem", problemDelete as never, "DELETE", `${adminA}/units/${unit.id}/problems/${p.id}`, { unitId: unit.id, problemId: p.id }),
        route("POST problems/preview", previewPost as never, "POST", `${adminA}/problems/preview`, {}, { bodyMd: "해킹" }),
        route("GET problem-images", problemImageGet as never, "GET", `${adminA}/problem-images`, {}, undefined, "?blob=" + crypto.randomUUID()),
        route("DELETE unit", unitDelete as never, "DELETE", `${adminA}/units/${unit.id}`, { unitId: unit.id }),
      ],
      { call, session: sB, teacherId: world.teacherB.id }, // 양성 대조는 삭제까지 하므로 아래에서 따로 한다
    );
    expect(await db.problem.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ bodyMd: "본문", published: false });
  });

  it("교사 A는 교사 B의 강좌에도 똑같이 403이다", async () => {
    const unitB = await makeUnit(courseB);
    const pB = await makeProblem(unitB.id);
    expect((await patchProblem(sA, courseB, unitB.id, pB.id, { bodyMd: "x" })).status).toBe(403);
    expect((await deleteProblem(sA, courseB, unitB.id, pB.id)).status).toBe(403);
    expect((await listAdminProblems(sA, courseB, unitB.id)).status).toBe(403);
    expect(await db.problem.count({ where: { id: pB.id } })).toBe(1);
  });

  it("무세션 401, 학생 세션 403, 임시 비밀번호 교체 전 교사 403 - admin 문항 라우트 전체", async () => {
    const unit = await makeUnit();
    const p = await makeProblem(unit.id);
    await whilePasswordChangePending(world.teacherA.id, async () => {
      for (const [as, status] of [[undefined, 401], [stA, 403], [sA, 403]] as const) {
        expect((await postUnit(as, courseA, { chapter: "c", section: "1", title: "t" })).status).toBe(status);
        expect((await patchUnit(as, courseA, unit.id, { title: "x" })).status).toBe(status);
        expect((await listAdminProblems(as, courseA, unit.id)).status).toBe(status);
        expect((await postProblem(as, courseA, unit.id, { difficulty: "low", bodyMd: "x" })).status).toBe(status);
        expect((await patchProblem(as, courseA, unit.id, p.id, { published: true })).status).toBe(status);
        expect((await deleteProblem(as, courseA, unit.id, p.id)).status).toBe(status);
      }
    });
    expect(await db.problem.count()).toBe(1);
  });

  it("다른 사이트에서 온 쓰기 요청(Origin)은 403이다", async () => {
    const unit = await makeUnit();
    const res = await call(adminProblemsPost, "POST", `${adminA}/units/${unit.id}/problems`, {
      as: sA,
      params: { courseId: courseA, unitId: unit.id },
      origin: "https://evil.example",
      body: { difficulty: "low", bodyMd: "x" },
    });
    expect(res.status).toBe(403);
    expect(await db.problem.count()).toBe(0);
  });
});

describe("렌더 비용 상한(#64 리뷰): 저장은 400으로 거부하고, 렌더 실패는 그 문항 하나에서 끝난다", () => {
  const { maxDepth, maxTableColumns, maxMathChars } = MARKDOWN_LIMITS;
  const heavy: [string, string, string][] = [
    ["인용 중첩", `${">".repeat(maxDepth + 1)} x`, "markdown_too_deep"],
    ["넓은 표", `|${"h|".repeat(maxTableColumns + 1)}\n|${"-|".repeat(maxTableColumns + 1)}\n`, "markdown_table_too_large"],
    ["펜스 수식", "```math\n" + "x".repeat(maxMathChars + 1) + "\n```", "markdown_math_too_long"],
    ["수식 합계", Array.from({ length: 4 }, () => `$${"x".repeat(900)}$`).join("\n\n"), "markdown_math_too_long"],
    ["매크로 정의(짧은 입력이 긴 출력으로 펼쳐진다)", `$\\def\\a{${"x+".repeat(900)}}${"\\a".repeat(45)}$`, "markdown_math_macro"],
    ["매크로 3단 중첩", "$\\def\\a{x+x}\\def\\b{\\a\\a\\a}\\def\\c{\\b\\b\\b}\\c\\c$", "markdown_math_macro"],
  ];

  it.each(heavy)("저장(추가·수정) 때 %s가 상한을 넘으면 400과 오류 코드·필드 이름이 있는 안내를 준다. 아무것도 저장되지 않는다", async (_label, md, code) => {
    const unit = await makeUnit();
    for (const field of ["bodyMd", "answerMd", "solutionMd"] as const) {
      const res = await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: "본문", [field]: md });
      expect(res.status, field).toBe(400);
      const error = (await body(res)).error;
      expect(error.code).toBe(code);
      expect(error.message).toContain({ bodyMd: "문항 본문", answerMd: "정답", solutionMd: "해설" }[field]);
    }
    expect(await db.problem.count()).toBe(0);
    const p = await makeProblem(unit.id, { bodyMd: "원래 본문" });
    const res = await patchProblem(sA, courseA, unit.id, p.id, { bodyMd: md });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe(code);
    expect((await db.problem.findUniqueOrThrow({ where: { id: p.id } })).bodyMd).toBe("원래 본문");
  });

  it("DB에 이미 들어 있는 무거운 글(저장 경로를 거치지 않은 것)이 있어도 단원 목록은 200이고 그 문항만 원문으로 나온다", async () => {
    const unit = await makeUnit();
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true } });
    const bad = await makeProblem(unit.id, { sort: 1, bodyMd: `${">".repeat(4000)} <b>x</b>`, answerMd: heavy[1][1], solutionMd: heavy[2][1] });
    const good = await makeProblem(unit.id, { sort: 2, bodyMd: "정상 $x^2$" });
    const student = await studentProblems(stA, courseA, unit.id);
    expect(student.status).toBe(200);
    const { problems } = await body(student);
    expect(problems.map((p: Json) => p.id)).toEqual([bad.id, good.id]);
    expect(problems[0].bodyHtml).toMatch(/^<pre><code>&#x3E;/);
    expect(problems[0].bodyHtml).not.toContain("<b>");
    expect(problems[1].bodyHtml).toContain('class="katex"');
    const answer = await studentAnswer(stA, courseA, bad.id);
    expect(answer.status).toBe(200);
    expect((await body(answer)).answerHtml).toMatch(/^<pre><code>\|h\|/);
    const teacher = await listAdminProblems(sA, courseA, unit.id);
    expect(teacher.status).toBe(200);
    expect(((await body(teacher)).problems as Json[])[1].bodyHtml).toContain('class="katex"');

    // 매크로 정의가 든 글이 DB에 있어도 렌더가 펼치지 않고 빨리 원문으로 끝난다(저장 경로를 거치지 않은 데이터).
    const macro = await makeProblem(unit.id, { sort: 3, bodyMd: heavy[4][1] });
    const started = Date.now();
    const again = await body(await studentProblems(stA, courseA, unit.id));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(again.problems.find((p: Json) => p.id === macro.id).bodyHtml).toMatch(/^<pre><code>\$\\def/);
  });
});

describe("저장된 마크다운은 렌더에서 정화된다(통합)", () => {
  it("XSS 입력을 저장해도 학생 응답과 교사 응답의 HTML에 실행 가능한 요소가 없다", async () => {
    const unit = await makeUnit();
    const evil = `<script>alert(1)</script> [x](javascript:alert(1)) ![p](https://evil.host/p.png) <img src=x onerror=alert(1)> $\\href{javascript:alert(1)}{x}$`;
    const created = (await body(await postProblem(sA, courseA, unit.id, { difficulty: "low", bodyMd: evil, answerMd: evil, solutionMd: evil, published: true }))).problem;
    await db.unit.update({ where: { id: unit.id }, data: { solutionVisibleLow: true } });
    const student = JSON.stringify([await body(await studentProblems(stA, courseA, unit.id)), await body(await studentAnswer(stA, courseA, created.id))]);
    const teacher = JSON.stringify([created.bodyHtml, created.answerHtml, created.solutionHtml]); // 마크다운 원문(bodyMd 등)은 그대로 돌려주므로 HTML 필드만 본다
    for (const html of [student, teacher]) {
      expect(html).not.toMatch(/<script|<img|<iframe|<[^>]*\sonerror|href=\\"javascript/i); // 태그처럼 보이는 글자는 &#x3C;로 이스케이프되어 나온다
    }
  });
});
