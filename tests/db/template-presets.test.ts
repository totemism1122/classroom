import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as teacherEntryGet } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/route";
import { PATCH as templatePatch } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/route";
import { POST as templatesPost } from "@/app/api/admin/courses/[courseId]/templates/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as submitPost } from "@/app/api/courses/[courseId]/entries/[entryId]/submit/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import type { MyEntry } from "@/modules/sheets/entries";
import type { TeacherEntry } from "@/modules/sheets/teacher-entries";
import type { SchemaIssue, TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { dbSnapshot } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 행별 문항 미리 지정(이슈 113, ADR 0022 결정 T): 템플릿 저장 검증, 학생 응답의 덧씌움, 지정 칸 쓰기 거부, 교사 화면. 라우트 핸들러를 실제 DB로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
vi.mock("@/modules/access", () => ({ isOpen: async () => true }));

const rawCall = routeCaller((token) => (cookie.token = token));
let studentId = "";
const call: typeof rawCall = (handler, method, path, opts = {}) => rawCall(handler, method, path, opts.as === st1 ? { ...opts, headers: { "x-student-id": studentId, ...opts.headers } } : opts);

let world: World;
let sA: string;
let st1: string;
let openId: string; // 이 강좌의 공개 문항
let hiddenId: string; // 이 강좌의 비공개 문항
let foreignId: string; // 다른 강좌의 문항

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  await db.sheetEntry.deleteMany();
  await db.sheetTemplate.deleteMany();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  studentId = world.studentA1.id;
  const unitA = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1 } });
  const unitB = await db.unit.create({ data: { courseId: world.courseB.id, chapter: "1. 수와 식", section: "1-1", title: "남의 단원", sort: 1 } });
  openId = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "mid", bodyMd: "다음 식을 인수분해하시오.", sort: 1, published: true } })).id;
  hiddenId = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "비공개 본문 비밀", sort: 1, published: false } })).id;
  foreignId = (await db.problem.create({ data: { unitId: unitB.id, difficulty: "low", bodyMd: "남의 강좌 문항", sort: 1, published: true } })).id;
});

const cid = () => world.courseA.id;
const schemaWith = (presets: Record<string, string> | undefined, over: Partial<TemplateSchema> = {}, refExtra: Record<string, unknown> = {}): TemplateSchema => ({
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 3,
  columns: [
    { key: "ref", label: "문항", type: "problem_ref", ...refExtra, ...(presets ? { presets } : {}) },
    { key: "attempt", label: "풀이", type: "long_text" },
  ],
  ...over,
});
const seedTemplate = (schema: TemplateSchema, published = true) =>
  db.sheetTemplate.create({ data: { courseId: cid(), title: "표", mode: schema.mode, schemaJson: schema as never, version: schema.version, published } });

const create = (schema: unknown) => call(templatesPost, "POST", `/api/admin/courses/${cid()}/templates`, { as: sA, params: { courseId: cid() }, body: { title: "새 표", schema } });
/** 편집기처럼 저장된 버전을 기대 버전으로 실어 보낸다. */
const patchTemplate = async (id: string, schema: TemplateSchema, extra: Record<string, unknown> = {}) => {
  const { version } = await db.sheetTemplate.findUniqueOrThrow({ where: { id }, select: { version: true } });
  return call(templatePatch, "PATCH", `/api/admin/courses/${cid()}/templates/${id}`, { as: sA, params: { courseId: cid(), templateId: id }, body: { schema: { ...schema, version }, ...extra } });
};
const issuesOf = async (res: Response) => (await json<{ issues: SchemaIssue[] }>(res)).issues;

const first = (templateId: string, body: unknown) => call(firstSavePost, "POST", `/api/courses/${cid()}/templates/${templateId}/entry`, { as: st1, params: { courseId: cid(), templateId }, body });
const patch = (entryId: string, body: unknown, version = 1) =>
  call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${entryId}`, { as: st1, params: { courseId: cid(), entryId }, body, headers: { "if-match": `"${version}"` } });
const mine = async () => (await json<{ entries: MyEntry[] }>(await call(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } }))).entries;
const cell = (rowId: string, key: string, value: unknown) => ({ rowId, key, value });
const stored = async (entryId: string) => (await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } })).dataJson as { rows: { id: string; cells: Record<string, unknown> }[] };

describe("템플릿 저장: 지정 문항 검증", () => {
  it("이 강좌의 문항이면 비공개 문항도 지정할 수 있다(생성·수정)", async () => {
    const res = await create(schemaWith({ r1: openId, r2: hiddenId }));
    expect(res.status).toBe(201);
    const { template } = await json<{ template: { id: string; schema: TemplateSchema } }>(res);
    expect((template.schema.columns[0] as { presets: unknown }).presets).toEqual({ r1: openId, r2: hiddenId });

    const t = await seedTemplate(schemaWith(undefined));
    const patched = await patchTemplate(t.id, schemaWith({ r3: hiddenId }));
    expect(patched.status).toBe(200);
    expect((await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).version).toBe(2);
  });

  it("다른 강좌의 문항·없는 문항은 400 invalid_schema이고 열·행 path를 알린다(아무것도 쓰지 않는다)", async () => {
    const res = await create(schemaWith({ r1: foreignId, r2: openId, r3: "00000000-0000-4000-8000-0000000000aa" }));
    expect(res.status).toBe(400);
    const issues = await issuesOf(res);
    expect(issues.map((i) => [i.path, i.code])).toEqual([["columns[0].presets.r1", "preset_problem"], ["columns[0].presets.r3", "preset_problem"]]);
    const t = await seedTemplate(schemaWith(undefined));
    const bad = await patchTemplate(t.id, schemaWith({ r1: foreignId }));
    expect(bad.status).toBe(400);
    expect((await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).version).toBe(1);
    expect(await db.sheetTemplate.count({ where: { title: "새 표" } })).toBe(0);
  });

  it("가변 행·포트폴리오에서는 400 presets_not_allowed", async () => {
    const growable = schemaWith({ r1: openId }, { rowMode: "growable", rowCount: undefined });
    const res = await create(growable);
    expect(res.status).toBe(400);
    expect((await issuesOf(res))[0].code).toBe("presets_not_allowed");
  });

  it("학생 기록이 있으면 지정 추가·변경·삭제는 400 presets_change이고, 같은 지정이면 다른 수정은 된다", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId }));
    await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { attempt: "풀이" } }] }, lastSavedAt: new Date() } });
    for (const next of [schemaWith({ r1: hiddenId }), schemaWith({ r1: openId, r2: hiddenId }), schemaWith(undefined)]) {
      const res = await patchTemplate(t.id, next);
      expect(res.status).toBe(400);
      expect((await issuesOf(res))[0]).toMatchObject({ path: "columns[0].presets", code: "presets_change" });
    }
    const ok = await patchTemplate(t.id, schemaWith({ r1: openId }, { rowCount: 5 }));
    expect(ok.status).toBe(200);
  });

  it("엔트리가 있고 숨긴 열에 지정이 있어도 고정 → 가변 전환은 rowMode 오류로 거부되고 숨긴 열의 지정은 남는다", async () => {
    const hiddenRef = { key: "old", label: "옛 문항", type: "problem_ref", hidden: true, presets: { r1: openId } };
    const t = await seedTemplate({ ...schemaWith(undefined), columns: [{ key: "attempt", label: "풀이", type: "text" }, hiddenRef as never] });
    await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { attempt: "풀이" } }] }, lastSavedAt: new Date() } });
    const grow = { ...schemaWith(undefined, { rowMode: "growable", rowCount: undefined }), columns: [{ key: "attempt", label: "풀이", type: "text" }] };
    const res = await patchTemplate(t.id, grow as TemplateSchema);
    expect(res.status).toBe(400);
    expect((await issuesOf(res))[0]).toMatchObject({ path: "rowMode", code: "row_mode_change" });
    const kept = (await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).schemaJson as unknown as TemplateSchema;
    expect(kept.rowMode).toBe("fixed");
    expect(kept.columns.find((c) => c.key === "old")).toMatchObject({ presets: { r1: openId } });
  });

  it("엔트리가 없으면 지정을 바꾸고 지울 수 있다. 지정했던 문항이 지워져도 다른 수정은 막히지 않는다", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId }));
    expect((await patchTemplate(t.id, schemaWith({ r1: hiddenId }))).status).toBe(200);
    expect((await patchTemplate(t.id, schemaWith(undefined))).status).toBe(200);
    expect(((await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).schemaJson as unknown as TemplateSchema).columns[0]).not.toHaveProperty("presets");

    const kept = await seedTemplate(schemaWith({ r1: openId }));
    await db.problem.delete({ where: { id: openId } });
    const res = await patchTemplate(kept.id, schemaWith({ r1: openId }), { title: "이름만 바꿈" });
    expect(res.status).toBe(200);
  });
});

describe("학생 응답: 지정 문항을 덧씌운다", () => {
  it("엔트리가 없어도 지정 행이 나온다: 공개 문항은 open(요약), 비공개는 hidden(요약 없음)이고 DB에는 저장하지 않는다", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId, r3: hiddenId }));
    const [entry] = await mine();
    expect(entry.entry).toMatchObject({ id: null, version: 0, status: "empty" });
    expect(entry.entry.data.rows.map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(entry.entry.data.rows[0].cells.ref).toMatchObject({ id: openId, state: "open", summary: expect.stringContaining("인수분해") });
    expect(entry.entry.data.rows[1].cells.ref).toEqual({ id: hiddenId, state: "hidden" });
    expect(JSON.stringify(entry)).not.toContain("비공개 본문 비밀");
    expect(entry.template.columns[0]).toMatchObject({ presets: { r1: openId, r3: hiddenId } });
    expect(await db.sheetEntry.count({ where: { templateId: t.id } })).toBe(0);
  });

  it("저장한 뒤에도 지정이 응답에 얹히고 data_json에는 학생이 쓴 값만 있다. 문항이 공개되면 같은 값이 open이 된다", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId, r2: hiddenId }));
    const created = await first(t.id, { cells: [cell("r1", "attempt", "풀이 하나")] });
    expect(created.status).toBe(201);
    const view = (await json<{ entry: MyEntry["entry"] }>(created)).entry;
    expect(view.data.rows.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(view.data.rows[0].cells).toMatchObject({ attempt: "풀이 하나", ref: { id: openId, state: "open" } });
    expect(await stored(view.id!)).toEqual({ rows: [{ id: "r1", cells: { attempt: "풀이 하나" } }] });

    await db.problem.update({ where: { id: hiddenId }, data: { published: true } });
    expect((await mine())[0].entry.data.rows[1].cells.ref).toMatchObject({ id: hiddenId, state: "open" });
  });

  it("값이 쓰인 적 없는 첫 저장 요청(빈 변경)에도 지정 행이 담긴 가상 응답이 온다", async () => {
    const t = await seedTemplate(schemaWith({ r2: openId }));
    const res = await first(t.id, { cells: [] });
    const view = (await json<{ entry: MyEntry["entry"] }>(res)).entry;
    expect(view).toMatchObject({ id: null, version: 0 });
    expect(view.data.rows).toHaveLength(1);
    expect(view.data.rows[0]).toMatchObject({ id: "r2", cells: { ref: { id: openId, state: "open" } } });
  });
});

describe("학생은 지정 칸을 바꿀 수 없다", () => {
  it("첫 저장·PATCH가 지정 칸을 쓰면(지움 포함) 400이고 같은 요청의 다른 셀도 쓰이지 않는다. 지정되지 않은 행의 같은 열은 쓸 수 있다", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId }));
    const firstBad = await first(t.id, { cells: [cell("r1", "ref", { id: hiddenId })] });
    expect(firstBad.status).toBe(400);
    expect(await errorCode(firstBad)).toBe("invalid_request");
    expect(await db.sheetEntry.count({ where: { templateId: t.id } })).toBe(0);

    const e = await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { attempt: "풀이" } }] }, lastSavedAt: new Date() } });
    const before = await dbSnapshot();
    for (const value of [{ id: hiddenId }, { id: openId }, null]) {
      const res = await patch(e.id, { cells: [cell("r1", "attempt", "바뀜"), cell("r1", "ref", value)] });
      expect(res.status).toBe(400);
      const { error } = await json<{ error: { code: string; message: string } }>(res);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("선생님이 정한 문항");
    }
    expect(await dbSnapshot()).toBe(before);

    const free = await patch(e.id, { cells: [cell("r2", "ref", { id: openId })] });
    expect(free.status).toBe(200);
    expect((await stored(e.id)).rows.find((r) => r.id === "r2")!.cells.ref).toMatchObject({ id: openId });
  });

  it("지정 칸이 필수 열이어도 제출은 그 칸 때문에 막히지 않는다", async () => {
    const schema = schemaWith({ r1: openId, r2: openId, r3: openId }, {}, { required: true });
    const t = await seedTemplate(schema);
    const e = await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { attempt: "풀이" } }] }, lastSavedAt: new Date() } });
    const res = await call(submitPost, "POST", `/api/courses/${cid()}/entries/${e.id}/submit`, { as: st1, params: { courseId: cid(), entryId: e.id }, empty: true });
    expect(res.status).toBe(200);
    expect(await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({ status: "submitted" });
  });
});

describe("교사 화면: 지정 문항 요약", () => {
  it("교사 엔트리 보기에 지정 문항이 요약으로 나온다(비공개 문항도)", async () => {
    const t = await seedTemplate(schemaWith({ r1: openId, r2: hiddenId }));
    const e = await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r3", cells: { attempt: "풀이" } }] }, lastSavedAt: new Date() } });
    const res = await call(teacherEntryGet, "GET", `/api/admin/courses/${cid()}/entries/${e.id}`, { as: sA, params: { courseId: cid(), entryId: e.id } });
    expect(res.status).toBe(200);
    const { entry } = await json<{ entry: TeacherEntry }>(res);
    expect(entry.data.rows.map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect(entry.data.rows[0].cells.ref).toMatchObject({ id: openId, state: "open", summary: expect.stringContaining("인수분해") });
    expect(entry.data.rows[1].cells.ref).toMatchObject({ id: hiddenId, state: "hidden", summary: expect.stringContaining("비공개 본문 비밀") });
  });
});
