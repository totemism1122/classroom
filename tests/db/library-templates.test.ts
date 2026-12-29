import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as libraryCopyPost } from "@/app/api/admin/courses/[courseId]/library-copy/route";
import { POST as duplicatePost } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/duplicate/route";
import { DELETE as templateDelete, PATCH as templatePatch } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/route";
import { GET as libraryGet } from "@/app/api/admin/library/route";
import { GET as libraryTemplateGet } from "@/app/api/admin/library/templates/[id]/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden, type IsolationRoute } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 템플릿 공유 라이브러리(이슈 113, ADR 0014·0022 결정 T): 교사가 서로의 템플릿을 읽고 내 강좌로 복사한다. 지정 문항은 내 강좌에 비공개 사본으로 함께 복사되고 지정이 사본을 가리킨다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const body = (res: Response) => json<Json>(res);

let world: World;
let courseA: string;
let courseB: string;
let courseRO: string; // 교사 B의 읽기 전용 학년도 강좌
let sA: string;
let sB: string;
let stA: string;
let stB: string;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
  courseB = world.courseB.id;
  courseRO = (await makeCourse({ teacher: world.teacherB, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 })).id;
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  await db.sheetEntry.deleteMany();
  await db.sheetTemplate.deleteMany();
  await db.problemImage.deleteMany();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  await db.fileBlob.deleteMany();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

const list = (as: string | undefined, query = "?kind=templates") => call(libraryGet, "GET", "/api/admin/library", { as, query });
const detail = (as: string | undefined, id: string) => call(libraryTemplateGet, "GET", `/api/admin/library/templates/${id}`, { as, params: { id } });
const copy = (as: string | undefined, courseId: string, data: unknown) =>
  call(libraryCopyPost, "POST", `/api/admin/courses/${courseId}/library-copy`, { as, params: { courseId }, body: data });

const MISSING = "00000000-0000-4000-8000-0000000000aa";

/** 교사 A의 강좌: 소단원 둘(문항 셋과 지정되지 않은 하나), 그림이 붙은 문항, 지정이 있는 템플릿과 학생 기록 하나 */
async function makeSource() {
  const unit1 = await db.unit.create({ data: { courseId: courseA, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1, solutionVisibleLow: true } });
  const unit2 = await db.unit.create({ data: { courseId: courseA, chapter: "2. 방정식", section: "2-1", title: "이차방정식", sort: 2 } });
  const blob = await db.fileBlob.create({ data: { storageKey: "tpl/img-1", originalName: "그림.png", mime: "image/png", size: 10, sha256: "1".repeat(64), createdByTeacherId: world.teacherA.id } });
  const p1 = await db.problem.create({ data: { unitId: unit1.id, difficulty: "mid", bodyMd: "첫째 문항 본문", answerMd: "정답1", solutionMd: "해설1", sort: 3, published: true, bodyHtml: "<p>첫째</p>", renderVersion: 1 } });
  const p2 = await db.problem.create({ data: { unitId: unit1.id, difficulty: "low", bodyMd: "둘째 문항(비공개)", sort: 1, published: false } });
  const p3 = await db.problem.create({ data: { unitId: unit2.id, difficulty: "high", bodyMd: "셋째 문항", sort: 1, published: true } });
  const notPreset = await db.problem.create({ data: { unitId: unit1.id, difficulty: "mid", bodyMd: "지정되지 않은 문항", sort: 4, published: true } });
  await db.problemImage.create({ data: { problemId: p1.id, blobId: blob.id, field: "body" } });
  const schema: TemplateSchema = {
    version: 4,
    mode: "assessment",
    layout: "rows",
    rowMode: "fixed",
    rowCount: 4,
    columns: [
      { key: "ref", label: "문항", type: "problem_ref", presets: { r1: p1.id, r2: p1.id, r3: p2.id, r4: p3.id } },
      { key: "attempt", label: "풀이", type: "long_text", required: true },
      { key: "gone", label: "지운 열", type: "problem_ref", hidden: true, presets: { r1: notPreset.id } },
      { key: "score", label: "점수", type: "number", teacherOnly: true },
    ],
  };
  const template = await db.sheetTemplate.create({ data: { courseId: courseA, title: "A의 수행평가", mode: "assessment", schemaJson: schema as never, version: 4, published: true } });
  await db.sheetEntry.create({ data: { templateId: template.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { attempt: "학생 풀이 비밀" } }] }, teacherJson: { cells: { r1: { score: 7 } } }, lastSavedAt: new Date() } });
  return { template, unit1, unit2, p1, p2, p3, notPreset, blob, schema };
}

const schemaOf = async (id: string) => (await db.sheetTemplate.findUniqueOrThrow({ where: { id } })).schemaJson as unknown as TemplateSchema;
const presetsOf = (schema: TemplateSchema) => (schema.columns.find((c) => c.key === "ref") as { presets?: Record<string, string> }).presets ?? {};

describe("권한 표: 목록·미리보기·복사", () => {
  it("무세션 401, 학생 403, 모든 교사는 읽는다", async () => {
    const { template } = await makeSource();
    for (const make of [(as: string | undefined) => list(as), (as: string | undefined) => detail(as, template.id)]) {
      expect((await make(undefined)).status).toBe(401);
      expect((await make(stA)).status).toBe(403);
      expect((await make(stB)).status).toBe(403);
      expect((await make(sA)).status).toBe(200);
      expect((await make(sB)).status).toBe(200);
    }
    expect((await copy(stB, courseB, { kind: "template", id: template.id })).status).toBe(403);
    expect((await copy(undefined, courseB, { kind: "template", id: template.id })).status).toBe(401);
  });

  it("복사는 내 강좌로만: 남의 강좌 id에는 403이고 DB가 바뀌지 않는다(양성 대조 포함)", async () => {
    const { template } = await makeSource();
    const routes: IsolationRoute[] = [
      { name: "템플릿 복사", handler: libraryCopyPost as never, method: "POST", path: `/api/admin/courses/${courseB}/library-copy`, params: { courseId: courseB }, body: { kind: "template", id: template.id } },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sA, teacherId: world.teacherA.id, ownerSession: sB });
  });

  it("다른 교사의 템플릿 수정·삭제·복제는 A의 강좌 경로로 403이고 DB가 그대로다", async () => {
    const { template } = await makeSource();
    const path = `/api/admin/courses/${courseA}/templates/${template.id}`;
    const params = { courseId: courseA, templateId: template.id };
    const routes: IsolationRoute[] = [
      { name: "템플릿 수정", handler: templatePatch as never, method: "PATCH", path, params, body: { title: "바꿈" } },
      { name: "템플릿 삭제", handler: templateDelete as never, method: "DELETE", path, params },
      { name: "템플릿 복제", handler: duplicatePost as never, method: "POST", path: `${path}/duplicate`, params, empty: true },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sB, teacherId: world.teacherB.id });
  });
});

describe("목록·미리보기", () => {
  it("교사 B가 A의 템플릿을 읽는다: 항목은 제목·종류·소유 교사·강좌·수정 시각뿐이고 보관한 것은 빠진다", async () => {
    const { template } = await makeSource();
    await db.sheetTemplate.create({ data: { courseId: courseA, title: "보관한 표", mode: "assessment", schemaJson: { ...(await schemaOf(template.id)), version: 1 } as never, version: 1, archivedAt: new Date() } });
    const { items } = await body(await list(sB));
    expect(items).toHaveLength(1);
    // 보관한 템플릿은 미리보기·복사도 목록과 같게 404다
    const archived = await db.sheetTemplate.findFirstOrThrow({ where: { title: "보관한 표" } });
    expect((await detail(sB, archived.id)).status).toBe(404);
    expect((await copy(sB, courseB, { kind: "template", id: archived.id })).status).toBe(404);
    expect(Object.keys(items[0]).sort()).toEqual(["courseLabel", "id", "kind", "ownerEmail", "title", "updatedAt"]);
    expect(items[0]).toMatchObject({ id: template.id, kind: "template", title: "A의 수행평가", ownerEmail: world.teacherA.email });
    expect(JSON.stringify(items)).not.toMatch(/학생|entry|score/);
  });

  it("미리보기: 숨기지 않은 열 정의와 지정 문항 요약(비공개 문항도), 학생 기록은 없다", async () => {
    const { template } = await makeSource();
    const res = await detail(sB, template.id);
    expect(res.status).toBe(200);
    const { template: view } = await body(res);
    expect(view).toMatchObject({ id: template.id, mode: "assessment", rowMode: "fixed", rowCount: 4, kind: "template" });
    expect(view.columns.map((c: Json) => c.key)).toEqual(["ref", "attempt", "score"]); // 숨긴 열 제외
    expect(view.presets.map((p: Json) => [p.row, p.key, p.column])).toEqual([[1, "ref", "문항"], [2, "ref", "문항"], [3, "ref", "문항"], [4, "ref", "문항"]]);
    expect(view.presets[0].summary).toContain("첫째 문항 본문");
    expect(view.presets[2].summary).toContain("둘째 문항(비공개)");
    expect(JSON.stringify(view)).not.toMatch(/학생 풀이 비밀|"score":7/);
    expect((await detail(sB, MISSING)).status).toBe(404);
    expect((await detail(sB, "not-a-uuid")).status).toBe(404);
  });
});

describe("복사", () => {
  it("사본: copied_from_id·비공개·version 1·제목 그대로·숨긴 열 제외·학생 기록 없음", async () => {
    const { template } = await makeSource();
    const res = await copy(sB, courseB, { kind: "template", id: template.id });
    expect(res.status).toBe(201);
    const { copy: made } = await body(res);
    expect(made).toMatchObject({ kind: "template", courseId: courseB, problems: 3 });
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: made.id }, include: { _count: { select: { entries: true } } } });
    expect(row).toMatchObject({ courseId: courseB, copiedFromId: template.id, published: false, archivedAt: null, version: 1, title: "A의 수행평가", mode: "assessment" });
    expect(row._count.entries).toBe(0);
    const schema = row.schemaJson as unknown as TemplateSchema;
    expect(schema.version).toBe(1);
    expect(schema.columns.map((c) => c.key)).toEqual(["ref", "attempt", "score"]);
    expect(await db.sheetEntry.count({ where: { template: { courseId: courseB } } })).toBe(0);
    // 원본은 그대로
    expect(await db.sheetTemplate.findUniqueOrThrow({ where: { id: template.id } })).toMatchObject({ version: 4, published: true });
    expect(await db.auditLog.count({ where: { action: "library.copy", actorId: world.teacherB.id, courseId: courseB } })).toBe(1);
  });

  it("제출 확인 문구도 함께 간다(ADR 0036)", async () => {
    const { template } = await makeSource();
    const schema = await schemaOf(template.id);
    await db.sheetTemplate.update({ where: { id: template.id }, data: { schemaJson: { ...schema, submitMessage: "확인 문구" } as never } });
    const { copy: made } = await body(await copy(sB, courseB, { kind: "template", id: template.id }));
    expect((await schemaOf(made.id)).submitMessage).toBe("확인 문구");
  });

  it("지정 문항: 내 강좌의 비공개 사본으로 한 번씩만 복사되고 지정이 사본을 가리킨다(같은 문항은 한 번, 원본 강좌 문항을 가리키지 않음)", async () => {
    const { template, p1, p2, p3, notPreset } = await makeSource();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "template", id: template.id }));
    const presets = presetsOf(await schemaOf(made.id));
    expect(Object.keys(presets)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(presets.r1).toBe(presets.r2); // 같은 문항은 한 번만 복사

    const copies = await db.problem.findMany({ where: { unit: { courseId: courseB } }, include: { unit: true } });
    expect(copies).toHaveLength(3); // p1·p2·p3. 지정되지 않은 문항과 숨긴 열의 지정 문항은 복사하지 않는다
    expect(copies.every((p) => p.published === false)).toBe(true);
    expect(new Set(copies.map((p) => p.copiedFromId))).toEqual(new Set([p1.id, p2.id, p3.id]));
    expect(copies.some((p) => p.copiedFromId === notPreset.id)).toBe(false);
    for (const id of Object.values(presets)) expect(copies.map((p) => p.id)).toContain(id);
    const sourceIds = new Set((await db.problem.findMany({ where: { unit: { courseId: courseA } }, select: { id: true } })).map((p) => p.id));
    for (const id of Object.values(presets)) expect(sourceIds.has(id)).toBe(false);
    // 지정이 가리키는 사본의 원본이 원래 지정과 같다
    const byId = new Map(copies.map((p) => [p.id, p.copiedFromId]));
    expect([presets.r1, presets.r2, presets.r3, presets.r4].map((id) => byId.get(id))).toEqual([p1.id, p1.id, p2.id, p3.id]);
    // 원문·렌더 결과는 그대로 옮긴다
    const first = copies.find((p) => p.copiedFromId === p1.id)!;
    expect(first).toMatchObject({ bodyMd: "첫째 문항 본문", answerMd: "정답1", solutionMd: "해설1", bodyHtml: "<p>첫째</p>", difficulty: "mid" });
  });

  it("소단원: 원본 소단원마다 새 소단원 하나(이름 같음·해설 공개 꺼짐·copied_from_id·강좌의 맨 끝)에 지정 문항만 담는다", async () => {
    const { template, unit1, unit2 } = await makeSource();
    const existing = await db.unit.create({ data: { courseId: courseB, chapter: "내 단원", section: "9-9", title: "내 소단원", sort: 5 } });
    await copy(sB, courseB, { kind: "template", id: template.id });
    const units = await db.unit.findMany({ where: { courseId: courseB }, orderBy: { sort: "asc" }, include: { problems: { orderBy: [{ difficulty: "asc" }, { sort: "asc" }] } } });
    expect(units.map((u) => [u.section, u.title, u.sort, u.copiedFromId])).toEqual([
      ["9-9", "내 소단원", 5, null],
      ["1-1", "다항식", 6, unit1.id],
      ["2-1", "이차방정식", 7, unit2.id],
    ]);
    expect(units[0].id).toBe(existing.id);
    expect(units[1]).toMatchObject({ chapter: "1. 수와 식", solutionVisibleLow: false, solutionVisibleMid: false, solutionVisibleHigh: false });
    expect(units[1].problems.map((p) => [p.difficulty, p.sort])).toEqual([["low", 1], ["mid", 1]]); // 지정되지 않은 문항(mid 4번)은 없다
    expect(units[2].problems).toHaveLength(1);
  });

  it("그림: 사본 문항이 같은 blob을 참조한다(파일은 새로 올리지 않고 참조 수 +1)", async () => {
    const { template, p1, blob } = await makeSource();
    await copy(sB, courseB, { kind: "template", id: template.id });
    const refs = await db.problemImage.findMany({ where: { blobId: blob.id } });
    expect(refs).toHaveLength(2);
    const copied = await db.problem.findFirstOrThrow({ where: { copiedFromId: p1.id } });
    expect(refs.map((r) => r.problemId)).toContain(copied.id);
    expect(await db.fileBlob.count()).toBe(1);
  });

  it("원본에서 지워졌거나 원본 강좌의 문항이 아닌 지정은 사본에서 빠진다(전부 빠지면 지정이 없다)", async () => {
    const { template, schema } = await makeSource();
    const foreignUnit = await db.unit.create({ data: { courseId: courseB, chapter: "c", section: "s", title: "남의 소단원", sort: 1 } });
    const foreign = await db.problem.create({ data: { unitId: foreignUnit.id, difficulty: "low", bodyMd: "다른 강좌 문항", published: true } });
    const ref = schema.columns[0] as { presets: Record<string, string> };
    ref.presets = { r1: MISSING, r2: foreign.id };
    await db.sheetTemplate.update({ where: { id: template.id }, data: { schemaJson: schema as never } });
    const before = await db.problem.count({ where: { unit: { courseId: courseB } } });
    const { copy: made } = await body(await copy(sB, courseB, { kind: "template", id: template.id }));
    expect(made.problems).toBe(0);
    expect(presetsOf(await schemaOf(made.id))).toEqual({});
    expect((await schemaOf(made.id)).columns[0]).not.toHaveProperty("presets");
    expect(await db.problem.count({ where: { unit: { courseId: courseB } } })).toBe(before);
  });

  it("지정이 없는 템플릿도 복사된다(문항·소단원은 만들지 않는다)", async () => {
    const plain: TemplateSchema = { version: 1, mode: "portfolio", layout: "rows", rowMode: "growable", columns: [{ key: "t", label: "글", type: "long_text" }] };
    const t = await db.sheetTemplate.create({ data: { courseId: courseA, title: "포트폴리오", mode: "portfolio", schemaJson: plain as never, version: 1 } });
    const res = await copy(sB, courseB, { kind: "template", id: t.id });
    expect(res.status).toBe(201);
    expect((await body(res)).copy.problems).toBe(0);
    expect(await db.unit.count({ where: { courseId: courseB } })).toBe(0);
  });

  it("같은 강좌로 복사해도 문항은 새로 복사된다(사본이 원본 문항에 매이지 않는다)", async () => {
    const { template, p1 } = await makeSource();
    const { copy: made } = await body(await copy(sA, courseA, { kind: "template", id: template.id }));
    const presets = presetsOf(await schemaOf(made.id));
    expect(presets.r1).not.toBe(p1.id);
    expect(await db.problem.findUniqueOrThrow({ where: { id: presets.r1 } })).toMatchObject({ copiedFromId: p1.id, published: false });
  });

  it("복사한 템플릿을 B가 고쳐도 원본은 그대로다(동기화 없음)", async () => {
    const { template } = await makeSource();
    const { copy: made } = await body(await copy(sB, courseB, { kind: "template", id: template.id }));
    const res = await call(templatePatch, "PATCH", `/api/admin/courses/${courseB}/templates/${made.id}`, { as: sB, params: { courseId: courseB, templateId: made.id }, body: { title: "B가 바꿈" } });
    expect(res.status).toBe(200);
    expect(await db.sheetTemplate.findUniqueOrThrow({ where: { id: template.id } })).toMatchObject({ title: "A의 수행평가" });
  });

  it("읽기 전용 학년도의 강좌로는 409이고 없는 원본은 404, 잘못된 요청은 400이며 아무것도 쓰지 않는다", async () => {
    const { template } = await makeSource();
    const before = await dbSnapshot();
    const ro = await copy(sB, courseRO, { kind: "template", id: template.id });
    expect(ro.status).toBe(409);
    expect(await errorCode(ro)).toBe("read_only");
    expect((await copy(sB, courseB, { kind: "template", id: MISSING })).status).toBe(404);
    expect((await copy(sB, courseB, { kind: "template", id: "x" })).status).toBe(400);
    expect((await copy(sB, courseB, { kind: "template", id: template.id, targetUnitId: MISSING })).status).toBe(400);
    expect(await dbSnapshot()).toBe(before);
  });

  it("한 트랜잭션: 복사 도중 실패하면(사본 문서 검증 실패) 문항·소단원도 남지 않는다", async () => {
    const { template, schema } = await makeSource();
    // 사본 문서가 규칙에 맞지 않게 되는 원본(열 key가 규칙 밖): 문항을 복사한 뒤 문서 검증에서 실패한다
    (schema.columns[1] as { key: string }).key = "1나쁜key";
    await db.sheetTemplate.update({ where: { id: template.id }, data: { schemaJson: schema as never } });
    const before = await dbSnapshot();
    const res = await copy(sB, courseB, { kind: "template", id: template.id });
    expect(res.status).toBe(400);
    expect(await dbSnapshot()).toBe(before);
    expect(await db.problem.count({ where: { unit: { courseId: courseB } } })).toBe(0);
  });
});
