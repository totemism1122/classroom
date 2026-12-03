import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as entryPatch } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/route";
import { PATCH as studentPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { loadAggregate } from "@/modules/sheets/aggregate";
import type { TeacherEntry } from "@/modules/sheets/teacher-entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 집계 보기(이슈 152): 읽기는 내보내기와 같은 소유자 조건 조회(loadAggregate), 일괄 점수는 기존 교사 PATCH를 엔트리마다 If-Match로 부른다.
// 한 엔트리가 409여도 나머지는 저장된다. 교사 간 403, 학생 열 쓰기 403(절대 규칙 4).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
vi.mock("@/modules/access", () => ({ isOpen: async () => true }));

const call = routeCaller((token) => (cookie.token = token));
let world: World;
let sA: string;
let sB: string;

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
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
});

const SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "소견", type: "text" },
    { key: "pt", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
    { key: "old", label: "옛 열", type: "text", hidden: true },
  ],
};

async function seed() {
  const template = await db.sheetTemplate.create({ data: { courseId: world.courseA.id, title: "집계 표", mode: "assessment", schemaJson: SCHEMA as never, version: 1, published: true } });
  const mk = (studentId: string, memo: string) =>
    db.sheetEntry.create({ data: { templateId: template.id, studentId, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo, old: "숨김" } }] }, submittedAt: new Date(), lastSavedAt: new Date() } });
  return { template, e1: await mk(world.studentA1.id, "첫째"), e2: await mk(world.studentA2.id, "둘째") };
}

const patch = (as: string, courseId: string, entryId: string, body: unknown, version: number) =>
  call(entryPatch, "PATCH", `/api/admin/courses/${courseId}/entries/${entryId}`, { as, params: { courseId, entryId }, body, headers: { "if-match": `"${version}"` } });

describe("집계 읽기 (loadAggregate)", () => {
  it("학생×행 표로 학생 열(숨긴 열 제외)·교사 열·총점·버전을 싣고, 엔트리가 없는 학생은 entryId가 null이다", async () => {
    const { template, e1 } = await seed();
    await db.sheetEntry.update({ where: { id: e1.id }, data: { score: 7, teacherJson: { cells: { r1: { pt: 3 } } } } });
    const agg = await loadAggregate(world.teacherA.id, world.courseA.id, template.id);
    expect(agg.columns.map((c) => [c.key, c.teacherOnly])).toEqual([["memo", false], ["pt", true]]);
    const first = agg.rows.filter((r) => r.studentId === world.studentA1.id);
    expect(first.map((r) => r.rowId)).toEqual(["r1", "r2"]);
    expect(first[0]).toMatchObject({ entryId: e1.id, version: 1, score: 7, first: true, cells: { memo: "첫째" }, teacher: { pt: 3 } });
    expect(first[1]).toMatchObject({ score: null, first: false });
    expect(JSON.stringify(agg)).not.toContain("숨김");
  });

  it("교사 간 격리: 다른 교사의 강좌는 403, 같은 강좌의 다른 템플릿 id는 404", async () => {
    const { template } = await seed();
    await expect(loadAggregate(world.teacherB.id, world.courseA.id, template.id)).rejects.toMatchObject({ status: 403 });
    await expect(loadAggregate(world.teacherA.id, world.courseA.id, "00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ status: 404 });
  });
});

describe("일괄 점수 (엔트리마다 PATCH + If-Match)", () => {
  it("한 엔트리가 409여도 나머지는 저장되고 충돌한 엔트리는 current로 최신 값을 돌려준다", async () => {
    const { e1, e2 } = await seed();
    const course = world.courseA.id;
    const stale = await db.sheetEntry.update({ where: { id: e2.id }, data: { version: { increment: 1 } } }); // 학생이 그 사이 저장했다
    const ok = await patch(sA, course, e1.id, { score: 9, cells: [{ rowId: "r1", key: "pt", value: 4 }] }, 1);
    const conflict = await patch(sA, course, e2.id, { score: 5 }, 1);
    expect(ok.status).toBe(200);
    expect(conflict.status).toBe(409);
    expect((await json<{ error: { code: string }; current: TeacherEntry }>(conflict)).current).toMatchObject({ id: e2.id, version: stale.version, score: null });
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e1.id } })).score?.toNumber()).toBe(9);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e2.id } })).score).toBeNull();
    const agg = await loadAggregate(world.teacherA.id, course, e1.templateId);
    expect(agg.rows.find((r) => r.entryId === e1.id)).toMatchObject({ score: 9, version: 2, teacher: { pt: 4 } });
  });

  it("절대 규칙 4: 학생 열을 쓰면 403이고 학생 입력은 그대로다. If-Match가 없으면 400", async () => {
    const { e1 } = await seed();
    const res = await patch(sA, world.courseA.id, e1.id, { cells: [{ rowId: "r1", key: "memo", value: "교사가 고침" }] }, 1);
    expect([res.status, await errorCode(res)]).toEqual([403, "student_column"]);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e1.id } })).dataJson).toMatchObject({ rows: [{ cells: { memo: "첫째" } }] });
    const none = await call(entryPatch, "PATCH", "/x", { as: sA, params: { courseId: world.courseA.id, entryId: e1.id }, body: { score: 1 } });
    expect(none.status).toBe(400);
  });

  it("다른 교사는 403이고 아무것도 쓰이지 않는다. 학생 세션도 403", async () => {
    const { e1 } = await seed();
    const res = await patch(sB, world.courseA.id, e1.id, { score: 1 }, 1);
    expect(res.status).toBe(403);
    const st = (await createSession({ studentId: world.studentA1.id })).token;
    const asStudent = await call(studentPatch, "PATCH", "/x", { as: st, params: { courseId: world.courseA.id, entryId: e1.id }, body: { cells: [] }, headers: { "if-match": '"1"', "x-student-id": world.studentA1.id } });
    expect(asStudent.status).not.toBe(200);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e1.id } })).score).toBeNull();
  });
});
