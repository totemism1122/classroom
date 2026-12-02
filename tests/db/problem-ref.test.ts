import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import type { EntryView, MyEntry } from "@/modules/sheets/entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { dbSnapshot } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// problem_ref 셀(이슈 110, ADR 0022 2절): 저장 검증(이 강좌의 공개 문항만, 400 invalid_problem_ref), 서버가 채우는 summary, 저장 뒤 비공개·삭제가 된 문항의 학생 응답. 라우트 핸들러를 실제 DB로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ open: true, calls: [] as unknown[][] }));
vi.mock("@/modules/access", () => ({
  isOpen: async (...args: unknown[]) => {
    access.calls.push(args);
    return access.open;
  },
}));

const rawCall = routeCaller((token) => (cookie.token = token));
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

let world: World;
let st1: string;
let openId: string; // 이 강좌의 공개 문항
let hiddenId: string; // 이 강좌의 비공개 문항
let otherCourseId: string; // 다른 강좌의 공개 문항
const MISSING = "00000000-0000-4000-8000-000000000001";

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  access.open = true;
  access.calls = [];
  await resetRuntime();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  studentOf.clear();
  studentOf.set(st1, world.studentA1.id);
  const unitA = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1 } });
  const unitB = await db.unit.create({ data: { courseId: world.courseB.id, chapter: "1. 수와 식", section: "1-1", title: "남의 단원", sort: 1 } });
  openId = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "mid", bodyMd: "다음 식을 인수분해하시오.\n\n$x^2-1$", sort: 1, published: true } })).id;
  hiddenId = (await db.problem.create({ data: { unitId: unitA.id, difficulty: "low", bodyMd: "비공개 본문 비밀", sort: 1, published: false } })).id;
  otherCourseId = (await db.problem.create({ data: { unitId: unitB.id, difficulty: "low", bodyMd: "남의 강좌 문항", sort: 1, published: true } })).id;
});

const SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 3,
  columns: [
    { key: "memo", label: "메모", type: "text" },
    { key: "ref", label: "문항", type: "problem_ref" },
    { key: "ref2", label: "문항 둘", type: "problem_ref" },
  ],
};
const seedTemplate = () => db.sheetTemplate.create({ data: { courseId: world.courseA.id, title: "표", mode: "assessment", schemaJson: SCHEMA as never, version: 1, published: true } });
const seedEntry = (templateId: string, data: unknown) =>
  db.sheetEntry.create({ data: { templateId, studentId: world.studentA1.id, status: "draft", dataJson: data as never, lastSavedAt: new Date() } });

const cid = () => world.courseA.id;
const first = (templateId: string, body: unknown) => call(firstSavePost, "POST", `/api/courses/${cid()}/templates/${templateId}/entry`, { as: st1, params: { courseId: cid(), templateId }, body });
const patch = (entryId: string, body: unknown, version = 1) =>
  call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${entryId}`, { as: st1, params: { courseId: cid(), entryId }, body, headers: { "if-match": `"${version}"` } });
const mine = () => call(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } });
const cell = (rowId: string, key: string, value: unknown) => ({ rowId, key, value });
const entryOf = async (res: Response) => (await json<{ entry: EntryView }>(res)).entry;
const stored = async (entryId: string) => (await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } })).dataJson as { rows: { id: string; cells: Record<string, unknown> }[] };

describe("저장: 이 강좌의 공개 문항만 고를 수 있다", () => {
  it("공개 문항이면 저장하고 summary를 서버가 채운다(학생이 보낸 summary는 버린다)", async () => {
    const t = await seedTemplate();
    const res = await first(t.id, { cells: [cell("r1", "ref", { id: openId, summary: "학생이 지어낸 요약" })] });
    expect(res.status).toBe(201);
    const entry = await entryOf(res);
    const saved = await stored(entry.id!);
    expect(saved.rows[0].cells.ref).toEqual({ id: openId, summary: "1-1 다항식 · 중 · 다음 식을 인수분해하시오. $x^2-1$" });
    // 학생 응답: 상태와 문항을 찾을 위치(소단원·난이도)를 곁들인다
    const unit = await db.problem.findUniqueOrThrow({ where: { id: openId }, select: { unitId: true } });
    expect(entry.data.rows[0].cells.ref).toEqual({ id: openId, state: "open", summary: "1-1 다항식 · 중 · 다음 식을 인수분해하시오. $x^2-1$", unitId: unit.unitId, difficulty: "mid" });
  });

  it.each([
    ["다른 강좌의 공개 문항", () => otherCourseId],
    ["이 강좌의 비공개 문항", () => hiddenId],
    ["없는 문항", () => MISSING],
  ])("%s이면 400 invalid_problem_ref이고 문제 id 목록을 싣고 아무것도 쓰지 않는다 (PATCH·첫 저장)", async (_name, id) => {
    const t = await seedTemplate();
    const e = await seedEntry(t.id, { rows: [{ id: "r1", cells: { memo: "안녕" } }] });
    const other = await seedTemplate();
    const before = await dbSnapshot();

    // 같은 요청의 나머지 셀(메모)도 함께 거부된다(한 트랜잭션): 화면이 문항 셀만 떼어 내고 다시 보낸다
    const res = await patch(e.id, { cells: [cell("r1", "memo", "바뀜"), cell("r2", "ref", { id: id() })] });
    expect(res.status).toBe(400);
    const body = await json<{ error: { code: string }; invalid: string[] }>(res);
    expect(body.error.code).toBe("invalid_problem_ref");
    expect(body.invalid).toEqual([id()]);

    const firstRes = await first(other.id, { cells: [cell("r1", "ref", { id: id() })] });
    expect(firstRes.status).toBe(400);
    expect(await errorCode(firstRes)).toBe("invalid_problem_ref");
    expect(await dbSnapshot()).toBe(before);
  });

  it("여러 셀 중 나쁜 것만 invalid 목록에 오르고(중복 없음), 좋은 것과 섞여도 전체가 거부된다", async () => {
    const t = await seedTemplate();
    const e = await seedEntry(t.id, { rows: [{ id: "r1", cells: { memo: "안녕" } }] });
    const res = await patch(e.id, { cells: [cell("r1", "ref", { id: openId }), cell("r2", "ref", { id: hiddenId }), cell("r3", "ref2", { id: hiddenId }), cell("r3", "ref", { id: MISSING })] });
    expect(res.status).toBe(400);
    expect((await json<{ invalid: string[] }>(res)).invalid.sort()).toEqual([hiddenId, MISSING].sort());
    expect(await stored(e.id)).toEqual({ rows: [{ id: "r1", cells: { memo: "안녕" } }] });
  });

  it("지움(null)은 문항 상태와 상관없이 통과하고 형식이 틀린 값은 기존 400 invalid_request다", async () => {
    const t = await seedTemplate();
    const e = await seedEntry(t.id, { rows: [{ id: "r1", cells: { ref: { id: hiddenId, summary: "옛 요약" } } }] });
    const bad = await patch(e.id, { cells: [cell("r1", "ref", { id: "not-a-uuid" })] });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("invalid_request");
    const res = await patch(e.id, { cells: [cell("r1", "ref", null)] });
    expect(res.status).toBe(200);
    expect(await stored(e.id)).toEqual({ rows: [] });
  });

  it("다른 셀만 고치는 요청은 이미 저장된 비공개·삭제 문항 값을 건드리지 않는다(값 보존)", async () => {
    const t = await seedTemplate();
    const e = await seedEntry(t.id, { rows: [{ id: "r1", cells: { ref: { id: hiddenId, summary: "옛 요약" }, ref2: { id: MISSING, summary: "지워진 요약" } } }] });
    const res = await patch(e.id, { cells: [cell("r1", "memo", "추가")] });
    expect(res.status).toBe(200);
    expect(await stored(e.id)).toEqual({ rows: [{ id: "r1", cells: { memo: "추가", ref: { id: hiddenId, summary: "옛 요약" }, ref2: { id: MISSING, summary: "지워진 요약" } } }] });
  });
});

describe("읽기: 저장된 문항이 비공개·삭제가 된 뒤", () => {
  it("비공개 문항은 hidden(요약 숨김), 지워진 문항은 deleted, 다시 공개하면 같은 값이 open으로 돌아온다. DB 값은 보존된다", async () => {
    const t = await seedTemplate();
    const saved = await entryOf(await first(t.id, { cells: [cell("r1", "ref", { id: openId }), cell("r2", "ref", { id: openId })] }));
    const rowsOf = async () => (await json<{ entries: MyEntry[] }>(await mine())).entries[0].entry.data.rows;

    await db.problem.update({ where: { id: openId }, data: { published: false } });
    const hidden = await rowsOf();
    for (const row of hidden) expect(row.cells.ref).toEqual({ id: openId, state: "hidden" }); // summary·unitId·difficulty 없음
    expect(JSON.stringify(hidden)).not.toContain("인수분해");
    // 쓰기 응답도 같다
    const patched = await entryOf(await patch(saved.id!, { cells: [cell("r1", "memo", "x")] }, saved.version));
    expect(patched.data.rows[0].cells.ref).toEqual({ id: openId, state: "hidden" });
    expect((await stored(saved.id!)).rows[1].cells.ref).toMatchObject({ id: openId, summary: expect.stringContaining("인수분해") });

    await db.problem.update({ where: { id: openId }, data: { published: true } });
    expect((await rowsOf())[0].cells.ref).toMatchObject({ id: openId, state: "open", summary: expect.stringContaining("인수분해") });

    await db.problem.delete({ where: { id: openId } });
    for (const row of await rowsOf()) expect(row.cells.ref).toEqual({ id: openId, state: "deleted" });
    expect((await stored(saved.id!)).rows[1].cells.ref).toMatchObject({ id: openId });
  });

  it("공개 상태에서 문항 본문이 고쳐지면 응답의 summary는 현재 문항으로 다시 계산되고 저장된 summary는 그대로다", async () => {
    const t = await seedTemplate();
    const saved = await entryOf(await first(t.id, { cells: [cell("r1", "ref", { id: openId })] }));
    await db.problem.update({ where: { id: openId }, data: { bodyMd: "고친 본문" } });
    const rows = (await json<{ entries: MyEntry[] }>(await mine())).entries[0].entry.data.rows;
    expect(rows[0].cells.ref).toMatchObject({ state: "open", summary: "1-1 다항식 · 중 · 고친 본문" });
    expect((await stored(saved.id!)).rows[0].cells.ref).toEqual({ id: openId, summary: expect.stringContaining("인수분해") });
  });

  it("다른 강좌의 문항 id가 저장돼 있어도(옛 데이터) deleted로만 보이고 그 문항의 내용·위치는 새지 않는다", async () => {
    const t = await seedTemplate();
    await seedEntry(t.id, { rows: [{ id: "r1", cells: { ref: { id: otherCourseId, summary: "남의 강좌 요약" } } }] });
    const { entries } = await json<{ entries: MyEntry[] }>(await mine());
    expect(entries[0].entry.data.rows[0].cells.ref).toEqual({ id: otherCourseId, state: "deleted" });
    expect(JSON.stringify(entries)).not.toContain("남의");
  });
});

describe("기존 규칙 회귀", () => {
  it("닫힌 시간(423)과 X-Student-Id(헤더 없음 400)는 문항 검사보다 앞이고, 거부된 요청은 아무것도 쓰지 않는다", async () => {
    const t = await seedTemplate();
    const e = await seedEntry(t.id, { rows: [{ id: "r1", cells: { memo: "안녕" } }] });
    const before = await dbSnapshot();
    access.open = false;
    const closed = await patch(e.id, { cells: [cell("r2", "ref", { id: hiddenId })] });
    expect(closed.status).toBe(423);
    access.open = true;
    const noHeader = await rawCall(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${e.id}`, { as: st1, params: { courseId: cid(), entryId: e.id }, body: { cells: [cell("r2", "ref", { id: openId })] }, headers: { "if-match": '"1"' } });
    expect(noHeader.status).toBe(400);
    expect(await errorCode(noHeader)).toBe("student_id_required");
    expect(await dbSnapshot()).toBe(before);
  });

  it("제출된 엔트리는 문항 검사보다 먼저 403 entry_locked다", async () => {
    const t = await seedTemplate();
    const e = await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo: "안녕" } }] }, lastSavedAt: new Date(), submittedAt: new Date() } });
    const res = await patch(e.id, { cells: [cell("r2", "ref", { id: hiddenId })] });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("entry_locked");
  });
});
