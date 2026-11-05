import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as unitPatch } from "@/app/api/admin/courses/[courseId]/units/[unitId]/route";
import { PATCH as problemPatch } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/[problemId]/route";
import { GET as adminProblemsGet, POST as adminProblemsPost } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/route";
import { POST as problemImagePost } from "@/app/api/admin/courses/[courseId]/problem-images/route";
import { PATCH as materialPatch } from "@/app/api/admin/courses/[courseId]/materials/[materialId]/route";
import { POST as materialsPost } from "@/app/api/admin/courses/[courseId]/materials/route";
import { POST as previewPost } from "@/app/api/admin/courses/[courseId]/problems/preview/route";
import { GET as studentMaterialGet } from "@/app/api/courses/[courseId]/materials/[materialId]/route";
import { GET as studentAnswerGet } from "@/app/api/courses/[courseId]/problems/[problemId]/answer/route";
import { GET as studentProblemsGet } from "@/app/api/courses/[courseId]/units/[unitId]/problems/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { RENDER_VERSION } from "@/modules/problems/render";
import { backfillRenders } from "@/modules/problems/render-backfill";
import { renderPoolStats } from "@/modules/problems/render-pool";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 렌더 결과 캐시(ADR 0020): 저장하면 캐시 열이 채워지고, 학생·교사의 읽기는 렌더하지 않고, 그림 주소는 응답 때 치환하며, 해설 공개는 응답 때 정한다.
// "렌더하지 않는다"는 기본 풀의 호출 수(renderPoolStats.runs)가 늘지 않았다는 사실로 확인한다(벽시계 시간이 아니다).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const body = (res: Response) => json<Json>(res);

let world: World;
let filesDir: string;
let sA: string;
let stA: string;
let courseA: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-render-cache-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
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
  sA = (await createSession({ teacherId: world.teacherA.id, mfaPending: false })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
});

const postProblem = (unitId: string, data: unknown) => call(adminProblemsPost, "POST", `/api/admin/courses/${courseA}/units/${unitId}/problems`, { as: sA, params: { courseId: courseA, unitId }, body: data });
const patchProblem = (unitId: string, problemId: string, data: unknown) =>
  call(problemPatch, "PATCH", `/api/admin/courses/${courseA}/units/${unitId}/problems/${problemId}`, { as: sA, params: { courseId: courseA, unitId, problemId }, body: data });
const patchUnit = (unitId: string, data: unknown) => call(unitPatch, "PATCH", `/api/admin/courses/${courseA}/units/${unitId}`, { as: sA, params: { courseId: courseA, unitId }, body: data });
const listProblems = (unitId: string) => call(adminProblemsGet, "GET", `/api/admin/courses/${courseA}/units/${unitId}/problems`, { as: sA, params: { courseId: courseA, unitId } });
const studentProblems = (unitId: string) => call(studentProblemsGet, "GET", `/api/courses/${courseA}/units/${unitId}/problems`, { as: stA, params: { courseId: courseA, unitId } });
const studentAnswer = (problemId: string) => call(studentAnswerGet, "GET", `/api/courses/${courseA}/problems/${problemId}/answer`, { as: stA, params: { courseId: courseA, problemId } });
const preview = (data: unknown) => call(previewPost, "POST", `/api/admin/courses/${courseA}/problems/preview`, { as: sA, params: { courseId: courseA }, body: data });
const postMaterial = (data: unknown) => call(materialsPost, "POST", `/api/admin/courses/${courseA}/materials`, { as: sA, params: { courseId: courseA }, body: data });
const patchMaterial = (materialId: string, data: unknown) =>
  call(materialPatch, "PATCH", `/api/admin/courses/${courseA}/materials/${materialId}`, { as: sA, params: { courseId: courseA, materialId }, body: data });
const studentMaterial = (materialId: string) => call(studentMaterialGet, "GET", `/api/courses/${courseA}/materials/${materialId}`, { as: stA, params: { courseId: courseA, materialId } });

const makeUnit = () => db.unit.create({ data: { courseId: courseA, chapter: "1. 수와 식", section: "1-1", title: "소단원", sort: 1 } });
const uploadImage = async () => {
  const res = await call(problemImagePost, "POST", `/api/admin/courses/${courseA}/problem-images`, {
    as: sA,
    params: { courseId: courseA },
    query: "?name=sample.png",
    raw: fixture("sample.png") as BodyInit,
    type: "application/octet-stream",
  });
  expect(res.status).toBe(201);
  return (await body(res)).blobId as string;
};
const runs = () => renderPoolStats.runs;

/** 학생·교사 읽기는 풀을 부르지 않는다: 블록 안의 호출 수가 늘지 않는다 */
async function withoutRendering<T>(work: () => Promise<T>): Promise<T> {
  const before = runs();
  const result = await work();
  expect(runs() - before, "읽기 경로가 렌더(풀 호출)를 했다").toBe(0);
  return result;
}

describe("저장하면 캐시 열이 채워진다", () => {
  it("문항: 생성·수정이 세 필드의 HTML과 render_version을 마크다운과 함께 쓴다", async () => {
    const unit = await makeUnit();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "**굵게** 본문", answerMd: "$x^2$", solutionMd: "해설 글", published: true }));
    expect(created.problem.bodyHtml).toContain("<strong>굵게</strong>");
    const row = await db.problem.findUniqueOrThrow({ where: { id: created.problem.id } });
    expect(row.renderVersion).toBe(RENDER_VERSION);
    expect(row.bodyHtml).toBe("<p><strong>굵게</strong> 본문</p>");
    expect(row.answerHtml).toContain('class="katex"');
    expect(row.solutionHtml).toBe("<p>해설 글</p>");

    // 본문만 고치면 세 필드를 다시 분석해 함께 쓴다(마크다운과 HTML이 어긋난 행이 없다)
    expect((await patchProblem(unit.id, row.id, { bodyMd: "# 새 제목" })).status).toBe(200);
    const patched = await db.problem.findUniqueOrThrow({ where: { id: row.id } });
    expect(patched.bodyHtml).toBe("<h2>새 제목</h2>");
    expect(patched.answerHtml).toBe(row.answerHtml);
    expect(patched.renderVersion).toBe(RENDER_VERSION);
  });

  it("마크다운이 바뀌지 않는 수정(공개·난이도)은 렌더하지 않는다", async () => {
    const unit = await makeUnit();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "본문", published: false }));
    const before = runs();
    expect((await patchProblem(unit.id, created.problem.id, { published: true, difficulty: "mid" })).status).toBe(200);
    expect(runs() - before).toBe(0);
    expect((await db.problem.findUniqueOrThrow({ where: { id: created.problem.id } })).bodyHtml).toBe("<p>본문</p>");
  });

  it("자료: 생성·본문 수정이 body_html과 render_version을 함께 쓴다(그림은 지운다)", async () => {
    const blobId = await uploadImage();
    const created = (await body(await postMaterial({ title: "안내", bodyMd: `## 안내\n\n![그림](blob:${blobId})`, published: true }))).material;
    const row = await db.material.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.renderVersion).toBe(RENDER_VERSION);
    expect(row.bodyHtml).toBe("<h2>안내</h2>\n<p></p>");
    expect((await patchMaterial(created.id, { bodyMd: "새 **본문**" })).status).toBe(200);
    expect((await db.material.findUniqueOrThrow({ where: { id: created.id } })).bodyHtml).toBe("<p>새 <strong>본문</strong></p>");
    const before = runs();
    expect((await patchMaterial(created.id, { title: "제목만" })).status).toBe(200);
    expect(runs() - before).toBe(0);
  });
});

describe("읽기는 렌더하지 않는다", () => {
  it("학생 문항 목록·정답 확인·자료 상세는 풀을 부르지 않는다", async () => {
    const unit = await makeUnit();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "본문 $x$", answerMd: "정답", solutionMd: "해설", published: true }));
    const material = (await body(await postMaterial({ title: "안내", bodyMd: "**안내**", published: true }))).material;
    await withoutRendering(async () => {
      const list = await body(await studentProblems(unit.id));
      expect(list.problems[0].bodyHtml).toContain("katex");
      expect((await body(await studentAnswer(created.problem.id))).answerHtml).toBe("<p>정답</p>");
      expect((await body(await studentMaterial(material.id))).material.bodyHtml).toBe("<p><strong>안내</strong></p>");
    });
  });

  it("교사 문항 목록도 풀을 부르지 않는다", async () => {
    const unit = await makeUnit();
    await postProblem(unit.id, { difficulty: "low", bodyMd: "본문", answerMd: "정답", solutionMd: "해설" });
    await withoutRendering(async () => {
      const list = await body(await listProblems(unit.id));
      expect(list.problems[0]).toMatchObject({ bodyHtml: "<p>본문</p>", answerHtml: "<p>정답</p>", solutionHtml: "<p>해설</p>" });
    });
  });
});

describe("해설 공개 토글은 응답 때 정해지고 즉시 반영된다", () => {
  it("해설이 비공개면 solutionHtml 필드가 없고, 켜면 바로 들어가고, 끄면 바로 빠진다(재렌더 없이)", async () => {
    const unit = await makeUnit();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "본문", answerMd: "정답", solutionMd: "해설 **글**", published: true }));
    const id = created.problem.id as string;
    await withoutRendering(async () => {
      const hidden = await body(await studentAnswer(id));
      expect(hidden).toEqual({ answerHtml: "<p>정답</p>" });
      expect(hidden).not.toHaveProperty("solutionHtml");
      expect(JSON.stringify(hidden)).not.toContain("해설");

      expect((await patchUnit(unit.id, { solutionVisibleLow: true })).status).toBe(200);
      expect(await body(await studentAnswer(id))).toEqual({ answerHtml: "<p>정답</p>", solutionHtml: "<p>해설 <strong>글</strong></p>" });

      expect((await patchUnit(unit.id, { solutionVisibleLow: false })).status).toBe(200);
      expect(await body(await studentAnswer(id))).not.toHaveProperty("solutionHtml");
    });
  });
});

describe("그림 주소는 응답 때 치환한다", () => {
  it("저장된 HTML에는 자리표시자, 교사 응답·학생 응답·미리보기에는 각자의 주소", async () => {
    const unit = await makeUnit();
    const blobId = await uploadImage();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: `![그림](blob:${blobId})`, answerMd: `![정답 그림](blob:${blobId})`, solutionMd: "", published: true }));
    const id = created.problem.id as string;

    const stored = await db.problem.findUniqueOrThrow({ where: { id } });
    expect(stored.bodyHtml).toBe(`<p><img src="/blob-ref/${blobId}" alt="그림"></p>`);
    expect(stored.answerHtml).toContain(`src="/blob-ref/${blobId}"`);

    const teacherUrl = `/api/admin/problems/${id}/images/${blobId}`;
    expect(created.problem.bodyHtml).toBe(`<p><img src="${teacherUrl}" alt="그림"></p>`);
    const teacherList = await body(await listProblems(unit.id));
    expect(teacherList.problems[0].answerHtml).toContain(`src="${teacherUrl}"`);

    const studentUrl = `/api/courses/${courseA}/problems/${id}/images/${blobId}`;
    expect((await body(await studentProblems(unit.id))).problems[0].bodyHtml).toBe(`<p><img src="${studentUrl}" alt="그림"></p>`);
    expect((await body(await studentAnswer(id))).answerHtml).toContain(`src="${studentUrl}"`);

    const previewed = await body(await preview({ bodyMd: `![그림](blob:${blobId})` }));
    expect(previewed.bodyHtml).toBe(`<p><img src="/api/admin/courses/${courseA}/problem-images?blob=${blobId}" alt="그림"></p>`);
  });
});

describe("시간 초과는 400 markdown_too_expensive로 저장하지 않는다", () => {
  const EMPHASIS = "*a".repeat(10_000); // 20,000자 필드 하나가 같은 스레드에서 검사 4.6초·렌더 4.7초

  it("문항 저장·수정·미리보기, 자료 저장", async () => {
    const unit = await makeUnit();
    const res = await postProblem(unit.id, { difficulty: "low", bodyMd: EMPHASIS });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toEqual({ code: "markdown_too_expensive", message: "문항 본문: 글이 너무 복잡해 처리할 수 없습니다." });
    expect(await db.problem.count()).toBe(0);

    const ok = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "정상" }));
    const patched = await patchProblem(unit.id, ok.problem.id, { solutionMd: EMPHASIS });
    expect(patched.status).toBe(400);
    expect(await errorCode(patched)).toBe("markdown_too_expensive");
    expect((await db.problem.findUniqueOrThrow({ where: { id: ok.problem.id } })).solutionMd).toBe("");

    expect(await errorCode(await preview({ bodyMd: EMPHASIS }))).toBe("markdown_too_expensive");

    const material = await postMaterial({ title: "x", bodyMd: EMPHASIS });
    expect(material.status).toBe(400);
    expect(await errorCode(material)).toBe("markdown_too_expensive");
    expect(await db.material.count()).toBe(0);
  }, 60_000);
});

describe("기존 데이터(render_version 0)는 읽을 때 한 번 채워진다", () => {
  it("학생 읽기가 풀로 렌더해 같은 행에 되쓰고, 두 번째 읽기는 렌더하지 않는다", async () => {
    const unit = await makeUnit();
    const blobId = await uploadImage();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: `본문 ![그림](blob:${blobId})`, answerMd: "정답", solutionMd: "해설", published: true }));
    const id = created.problem.id as string;
    // 마이그레이션 직후의 모양: 캐시 열이 비어 있다(problem_images 참조는 그대로)
    await db.problem.update({ where: { id }, data: { bodyHtml: "", answerHtml: "", solutionHtml: "", renderVersion: 0 } });

    const before = runs();
    const list = await body(await studentProblems(unit.id));
    expect(list.problems[0].bodyHtml).toBe(`<p>본문 <img src="/api/courses/${courseA}/problems/${id}/images/${blobId}" alt="그림"></p>`);
    expect(runs() - before, "비용을 읽는 요청이 한 번 떠안는다").toBeGreaterThan(0);
    const filled = await db.problem.findUniqueOrThrow({ where: { id } });
    expect(filled.renderVersion).toBe(RENDER_VERSION);
    expect(filled.bodyHtml).toContain(`src="/blob-ref/${blobId}"`);
    expect(filled.solutionHtml).toBe("<p>해설</p>");

    await withoutRendering(async () => {
      await studentProblems(unit.id);
      await studentAnswer(id);
    });
  });

  it("자료 읽기도 같다", async () => {
    const material = await db.material.create({ data: { courseId: courseA, title: "옛 자료", bodyMd: "**옛** 본문", published: true } });
    expect((await body(await studentMaterial(material.id))).material.bodyHtml).toBe("<p><strong>옛</strong> 본문</p>");
    expect((await db.material.findUniqueOrThrow({ where: { id: material.id } })).renderVersion).toBe(RENDER_VERSION);
    await withoutRendering(() => studentMaterial(material.id));
  });

  it("옛 렌더러 버전의 행도 다시 렌더한다(렌더러 규칙이 바뀌었을 때)", async () => {
    const material = await db.material.create({ data: { courseId: courseA, title: "x", bodyMd: "새 **규칙**", bodyHtml: "<p>옛 출력</p>", renderVersion: RENDER_VERSION - 1, published: true } });
    expect((await body(await studentMaterial(material.id))).material.bodyHtml).toBe("<p>새 <strong>규칙</strong></p>");
  });

  it("지연 채움은 그 사이 저장된 글을 덮어쓰지 않는다(마크다운이 읽은 값 그대로일 때만 쓴다)", async () => {
    const material = await db.material.create({ data: { courseId: courseA, title: "x", bodyMd: "옛 본문", published: true } });
    const { renderStaleMaterial } = await import("@/modules/materials/service");
    // 렌더하는 동안 다른 요청이 새 본문을 저장한 것처럼, 읽은 본문과 다른 값을 같은 행에 먼저 쓴다
    const pending = renderStaleMaterial(material.id);
    await db.material.update({ where: { id: material.id }, data: { bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", renderVersion: RENDER_VERSION } });
    await pending;
    expect(await db.material.findUniqueOrThrow({ where: { id: material.id } })).toMatchObject({ bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>" });
  });
});

describe("백필", () => {
  it("캐시가 없는 문항·자료를 모두 채우고, 두 번째 실행은 할 일이 없다", async () => {
    const unit = await makeUnit();
    const blobId = await uploadImage();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: `![그림](blob:${blobId})`, answerMd: "$x$", solutionMd: "해설" }));
    await db.problem.update({ where: { id: created.problem.id }, data: { bodyHtml: "", answerHtml: "", solutionHtml: "", renderVersion: 0 } });
    const plain = await db.problem.create({ data: { unitId: unit.id, difficulty: "mid", bodyMd: "바로 만든 문항", sort: 2 } }); // API를 거치지 않은 옛 모양
    const material = await db.material.create({ data: { courseId: courseA, title: "옛 자료", bodyMd: "## 옛" } });

    expect(await backfillRenders()).toEqual({ problems: 2, materials: 1, failed: 0 });

    const first = await db.problem.findUniqueOrThrow({ where: { id: created.problem.id } });
    expect(first).toMatchObject({ renderVersion: RENDER_VERSION, solutionHtml: "<p>해설</p>" });
    expect(first.bodyHtml).toBe(`<p><img src="/blob-ref/${blobId}" alt="그림"></p>`);
    expect(first.answerHtml).toContain("katex");
    expect(await db.problem.findUniqueOrThrow({ where: { id: plain.id } })).toMatchObject({ renderVersion: RENDER_VERSION, bodyHtml: "<p>바로 만든 문항</p>" });
    expect(await db.material.findUniqueOrThrow({ where: { id: material.id } })).toMatchObject({ renderVersion: RENDER_VERSION, bodyHtml: "<h2>옛</h2>" });

    expect(await backfillRenders()).toEqual({ problems: 0, materials: 0, failed: 0 });
  });

  it("너무 비싼 옛 글은 원문 폴백으로 채우고(같은 렌더를 반복하지 않는다) 다른 행은 계속 채운다", async () => {
    const unit = await makeUnit();
    const heavy = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "<b>" + "*a".repeat(10_000), sort: 1 } });
    const fine = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "정상", sort: 2 } });
    expect(await backfillRenders()).toMatchObject({ problems: 2, failed: 0 });
    const stored = await db.problem.findUniqueOrThrow({ where: { id: heavy.id } });
    expect(stored.renderVersion).toBe(RENDER_VERSION);
    expect(stored.bodyHtml.startsWith("<pre><code>&#x3C;b&#x3E;")).toBe(true);
    expect((await db.problem.findUniqueOrThrow({ where: { id: fine.id } })).bodyHtml).toBe("<p>정상</p>");
  }, 60_000);
});
