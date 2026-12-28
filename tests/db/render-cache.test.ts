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
import { RENDER_VERSION, TEST_BLOCK_SOURCE } from "@/modules/problems/render";
import { backfillRenders } from "@/modules/problems/render-backfill";
import { createProblem } from "@/modules/problems/problems";
import { ensureProblemRendered, RENDERABLE_SELECT, renderStaleMaterial, renderStaleProblem } from "@/modules/problems/render-cache";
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

// 경쟁 시험용 훅(결정적): 분석·렌더·트랜잭션 안 소단원 확인 앞에서 시험이 쥔 promise를 기다리게 한다. 훅이 없으면 그대로 부른다.
const hooks = vi.hoisted(() => ({
  analyze: null as (() => Promise<void>) | null,
  render: null as (() => Promise<void>) | null,
  unitInTx: null as (() => Promise<void>) | null,
}));
vi.mock("@/modules/problems/render-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/problems/render-cache")>();
  return {
    ...actual,
    analyzeField: async (...args: Parameters<typeof actual.analyzeField>) => {
      await hooks.analyze?.();
      return actual.analyzeField(...args);
    },
  };
});
vi.mock("@/modules/problems/render-pool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/problems/render-pool")>();
  return {
    ...actual,
    renderMarkdownHtml: async (...args: Parameters<typeof actual.renderMarkdownHtml>) => {
      await hooks.render?.();
      return actual.renderMarkdownHtml(...args);
    },
  };
});
vi.mock("@/modules/problems/units", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/problems/units")>();
  const { db: realDb } = await import("@/lib/db");
  return {
    ...actual,
    // 트랜잭션 안(client가 db가 아님)의 소단원 확인 앞에서만 멈춘다: 분석이 끝나고 잠금 전의 구간이다
    findOwnUnit: async (client: Parameters<typeof actual.findOwnUnit>[0], ...rest: Parameters<typeof actual.findOwnUnit> extends [unknown, ...infer R] ? R : never) => {
      if (client !== realDb) await hooks.unitInTx?.();
      return actual.findOwnUnit(client, ...rest);
    },
  };
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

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
  hooks.analyze = hooks.render = hooks.unitInTx = null;
  cookie.token = undefined;
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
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
const postMaterial = (data: unknown) => call(materialsPost, "POST", `/api/admin/courses/${courseA}/materials`, { as: sA, params: { courseId: courseA }, body: { category: "document", ...(data as object) } });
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

describe("부분 수정(PATCH)의 경쟁: 분석은 잠금 밖이라 잠금 뒤에 글이 달라졌는지 본다", () => {
  const setup = async () => {
    const unit = await makeUnit();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: "본문", answerMd: "정답", solutionMd: "해설", published: false }));
    return { unit, id: created.problem.id as string };
  };

  it("(a) 본문을 분석하는 동안 다른 요청이 정답을 바꾸면 409이고, 행은 그대로다(분석한 글이 현재 글이 아니다)", async () => {
    const { unit, id } = await setup();
    const before = await db.problem.findUniqueOrThrow({ where: { id } });
    const gate = deferred();
    const entered = deferred();
    hooks.analyze = async () => {
      entered.resolve();
      await gate.promise;
    };
    const pending = patchProblem(unit.id, id, { bodyMd: "새 본문" });
    await entered.promise;
    await db.problem.update({ where: { id }, data: { answerMd: "다른 탭의 정답" } });
    gate.resolve();
    const res = await pending;
    expect(res.status).toBe(409);
    const after = await db.problem.findUniqueOrThrow({ where: { id } });
    expect(after).toMatchObject({ bodyMd: before.bodyMd, bodyHtml: before.bodyHtml, answerMd: "다른 탭의 정답" });
  });

  it("(b) 마크다운을 바꾸지 않는 수정(공개 여부)은 같은 조건에서도 200이다(비교할 분석이 없다)", async () => {
    const { unit, id } = await setup();
    const gate = deferred();
    const entered = deferred();
    hooks.unitInTx = async () => {
      entered.resolve();
      await gate.promise;
    };
    const pending = patchProblem(unit.id, id, { published: true });
    await entered.promise; // 앞 구간(base 읽기)이 끝나고 트랜잭션에 들어간 상태
    await db.problem.update({ where: { id }, data: { answerMd: "다른 탭의 정답" } });
    gate.resolve();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await db.problem.findUniqueOrThrow({ where: { id } })).toMatchObject({ published: true, answerMd: "다른 탭의 정답" });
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
  const EMPHASIS = TEST_BLOCK_SOURCE; // 막히는 작업(시험 전용): 입력의 비용이 아니라 worker가 막혀 풀의 시간 제한(1.5초)에 걸린다(ADR 0020 7절). 실제로는 `*a` × 1만 회 같은 글이 같은 결과를 낸다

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
    const material = await db.material.create({ data: { courseId: courseA, category: "document", title: "옛 자료", bodyMd: "**옛** 본문", published: true } });
    expect((await body(await studentMaterial(material.id))).material.bodyHtml).toBe("<p><strong>옛</strong> 본문</p>");
    expect((await db.material.findUniqueOrThrow({ where: { id: material.id } })).renderVersion).toBe(RENDER_VERSION);
    await withoutRendering(() => studentMaterial(material.id));
  });

  it("옛 렌더러 버전의 행도 다시 렌더한다(렌더러 규칙이 바뀌었을 때)", async () => {
    const material = await db.material.create({ data: { courseId: courseA, category: "document", title: "x", bodyMd: "새 **규칙**", bodyHtml: "<p>옛 출력</p>", renderVersion: RENDER_VERSION - 1, published: true } });
    expect((await body(await studentMaterial(material.id))).material.bodyHtml).toBe("<p>새 <strong>규칙</strong></p>");
  });

  it("자료의 지연 채움은 렌더하는 동안 저장된 글을 덮어쓰지 않는다(마크다운이 읽은 값 그대로일 때만 쓴다)", async () => {
    const material = await db.material.create({ data: { courseId: courseA, category: "document", title: "x", bodyMd: "옛 본문", published: true } });
    const gate = deferred();
    const entered = deferred();
    hooks.render = async () => {
      entered.resolve();
      await gate.promise;
    };
    const pending = renderStaleMaterial(material.id); // 옛 본문을 읽고 렌더 앞에서 멈춘다
    await entered.promise;
    await db.material.update({ where: { id: material.id }, data: { bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", renderVersion: RENDER_VERSION } });
    gate.resolve();
    expect(await pending).toBe("<p>옛 본문</p>"); // 이 요청의 응답은 읽은 본문의 렌더
    expect(await db.material.findUniqueOrThrow({ where: { id: material.id } })).toMatchObject({ bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>" }); // 행은 새 글 그대로
  });

  it("옛 사본을 든 요청은 그 사이 교사가 저장했어도 읽은 마크다운의 렌더를 돌려주고 저장된 행은 건드리지 않는다(다시 읽은 행은 마크다운이 같을 때만 쓴다)", async () => {
    const unit = await makeUnit();
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "옛 본문", answerMd: "옛 정답", published: true } });
    const stale = await db.problem.findUniqueOrThrow({ where: { id: problem.id }, select: RENDERABLE_SELECT });
    await db.problem.update({ where: { id: problem.id }, data: { bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", renderVersion: RENDER_VERSION } }); // 교사 저장을 흉내 낸다
    expect(await ensureProblemRendered(stale)).toMatchObject({ bodyHtml: "<p>옛 본문</p>", answerHtml: "<p>옛 정답</p>" });
    expect(await db.problem.findUniqueOrThrow({ where: { id: problem.id } })).toMatchObject({ bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", renderVersion: RENDER_VERSION });
  });

  it("문항의 지연 채움도 같다(ensureProblemRendered)", async () => {
    const unit = await makeUnit();
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "옛 본문", answerMd: "옛 정답", published: true } });
    const gate = deferred();
    const entered = deferred();
    hooks.render = async () => {
      entered.resolve();
      await gate.promise;
    };
    const pending = renderStaleProblem(problem.id);
    await entered.promise;
    await db.problem.update({ where: { id: problem.id }, data: { bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", renderVersion: RENDER_VERSION } });
    gate.resolve();
    expect(await pending).toMatchObject({ bodyHtml: "<p>옛 본문</p>", answerHtml: "<p>옛 정답</p>" });
    expect(await db.problem.findUniqueOrThrow({ where: { id: problem.id } })).toMatchObject({ bodyMd: "새 본문", bodyHtml: "<p>새 본문</p>", answerHtml: "", renderVersion: RENDER_VERSION });
  });

  it("백필 전에 학생 30명이 같은 문항·자료를 동시에 열어도 모두 200이고 렌더는 한 번만 한다(같은 행의 채움을 합친다)", async () => {
    const unit = await makeUnit();
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "본문", answerMd: "정답", solutionMd: "해설", published: true } });
    const material = await db.material.create({ data: { courseId: courseA, category: "document", title: "x", bodyMd: "**자료**", published: true } });
    const before = runs();
    const responses = await Promise.all([
      ...Array.from({ length: 30 }, () => studentAnswer(problem.id)),
      ...Array.from({ length: 30 }, () => studentMaterial(material.id)),
    ]);
    expect(responses.map((res) => res.status)).toEqual(Array(60).fill(200));
    expect(runs() - before, "문항 세 필드 + 자료 한 필드").toBe(4);
  });

  it("채움이 끝난 직후 옛 사본(render_version 0)으로 다시 부르면 다시 렌더하지 않고 저장된 HTML을 돌려준다", async () => {
    const unit = await makeUnit();
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "본문", answerMd: "정답", solutionMd: "해설", published: true } });
    // 채움 전에 읽어 둔 사본을 채움이 끝난 뒤 다시 쓴다: 늦게 온 요청이 겪는 창을 부하·타이머 없이 결정적으로 재현한다.
    const stale = await db.problem.findUniqueOrThrow({ where: { id: problem.id }, select: RENDERABLE_SELECT });
    const before = runs();
    const first = await ensureProblemRendered(stale);
    expect(runs() - before, "문항 세 필드").toBe(3);
    const second = await ensureProblemRendered(stale);
    expect(runs() - before, "다시 렌더하지 않는다").toBe(3);
    expect(second).toEqual(first);
  });

  it("캐시가 없는 문항이 많아도(대기열 8보다 많은 행을 여러 요청이 동시에 읽어도) 503이 나지 않는다(동시에 채우는 행 수를 제한한다)", async () => {
    const unit = await makeUnit();
    for (let i = 1; i <= 12; i++) await db.problem.create({ data: { unitId: unit.id, difficulty: "low", sort: i, bodyMd: `본문 ${i}`, answerMd: `정답 ${i}`, solutionMd: `해설 ${i}`, published: true } });
    const responses = await Promise.all(Array.from({ length: 30 }, () => studentProblems(unit.id)));
    expect(responses.map((res) => res.status)).toEqual(Array(30).fill(200));
    expect((await body(responses[0])).problems).toHaveLength(12);
    expect(await db.problem.count({ where: { renderVersion: RENDER_VERSION } })).toBe(12);
  }, 60_000);
});

describe("지연 채움과 교사 저장이 겹쳐도 503이 나지 않는다", () => {
  it("캐시 없는 문항 12개를 학생 30요청이 읽는 동안 교사 두 명이 동시에 저장한다(지연 채움은 풀 worker를 하나 남기고, 세 필드를 차례로 렌더한다)", async () => {
    const unit = await makeUnit();
    const unitB = await db.unit.create({ data: { courseId: world.courseB.id, chapter: "1. 수와 식", section: "1-1", title: "B 소단원", sort: 1 } });
    for (let i = 1; i <= 12; i++) await db.problem.create({ data: { unitId: unit.id, difficulty: "low", sort: i, bodyMd: `본문 ${i}`, answerMd: `정답 ${i}`, solutionMd: `해설 ${i}`, published: true } });
    // 교사의 저장은 서비스를 바로 부른다(라우트 시험 도구는 요청마다 세션 쿠키를 한 값으로 둬서 서로 다른 세션을 동시에 쓸 수 없다)
    const input = { difficulty: "low" as const, bodyMd: "새 본문 $x^2$", answerMd: "새 정답", solutionMd: "새 해설", published: false };
    const [students, savedA, savedB] = await Promise.all([
      Promise.all(Array.from({ length: 30 }, () => studentProblems(unit.id))),
      createProblem(world.teacherA.id, courseA, unit.id, input),
      createProblem(world.teacherB.id, world.courseB.id, unitB.id, input),
    ]);
    expect(students.map((res) => res.status)).toEqual(Array(30).fill(200));
    expect(savedA.bodyHtml).toContain("katex");
    expect(savedB.answerHtml).toBe("<p>새 정답</p>");
    expect(await db.problem.count({ where: { renderVersion: RENDER_VERSION } })).toBe(14);
  }, 60_000);
});

describe("백필", () => {
  it("캐시가 없는 문항·자료를 모두 채우고, 두 번째 실행은 할 일이 없다", async () => {
    const unit = await makeUnit();
    const blobId = await uploadImage();
    const created = await body(await postProblem(unit.id, { difficulty: "low", bodyMd: `![그림](blob:${blobId})`, answerMd: "$x$", solutionMd: "해설" }));
    await db.problem.update({ where: { id: created.problem.id }, data: { bodyHtml: "", answerHtml: "", solutionHtml: "", renderVersion: 0 } });
    const plain = await db.problem.create({ data: { unitId: unit.id, difficulty: "mid", bodyMd: "바로 만든 문항", sort: 2 } }); // API를 거치지 않은 옛 모양
    const material = await db.material.create({ data: { courseId: courseA, category: "document", title: "옛 자료", bodyMd: "## 옛" } });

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
    const heavy = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: TEST_BLOCK_SOURCE, sort: 1 } });
    const fine = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "정상", sort: 2 } });
    expect(await backfillRenders()).toMatchObject({ problems: 2, failed: 0 });
    const stored = await db.problem.findUniqueOrThrow({ where: { id: heavy.id } });
    expect(stored.renderVersion).toBe(RENDER_VERSION);
    expect(stored.bodyHtml).toBe(`<pre><code>${TEST_BLOCK_SOURCE}</code></pre>`);
    expect((await db.problem.findUniqueOrThrow({ where: { id: fine.id } })).bodyHtml).toBe("<p>정상</p>");
  }, 60_000);
});
