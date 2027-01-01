import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as reopenPost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/reopen/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as submitPost } from "@/app/api/courses/[courseId]/entries/[entryId]/submit/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { PERIODIC_SNAPSHOT_KEEP, PERIODIC_SNAPSHOT_MS, createFirstEntry, saveEntryChanges, submitEntry, listMyAssessments, type EntryView, type MyEntry } from "@/modules/sheets/entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 엔트리 API(이슈 107, ADR 0022 2·3절): 첫 저장·자동 저장 PATCH·제출·재작성 허용·내 엔트리 읽기. 라우트 핸들러를 실제 DB로 부른다.
// 시각이 걸린 시험(periodic 스냅숏)은 서비스의 `at` 인자로 고정한다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
// 3단계의 isOpen은 항상 true다. 423 분기 연결을 보려고 시험이 닫을 수 있게 감싼다(호출 인자도 기록한다).
const access = vi.hoisted(() => ({ open: true, calls: [] as unknown[][] }));
vi.mock("@/modules/access", () => ({
  isOpen: async (...args: unknown[]) => {
    access.calls.push(args);
    return access.open;
  },
}));

const rawCall = routeCaller((token) => (cookie.token = token));
// 학생 세션 토큰 → 학생 id. 화면 클라이언트처럼 학생 요청에는 기대 학생 헤더(X-Student-Id)를 항상 싣는다(ADR 0022 2절 M1). 헤더 없는 요청·다른 학생 값은 rawCall로 직접 부른다.
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

let world: World;
let courseRO: { id: string }; // 교사 A의 읽기 전용 학년도 강좌
let studentRO: { id: string };
let sA: string; // 교사 A
let sB: string; // 교사 B
let st1: string; // 학생 A1
let st2: string; // 학생 A2
let stB: string; // 다른 강좌 학생
let stRO: string;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
  studentRO = await makeStudent({ course: courseRO, number: 1 });
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  access.open = true;
  access.calls = [];
  await resetRuntime();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  st2 = (await createSession({ studentId: world.studentA2.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
  stRO = (await createSession({ studentId: studentRO.id })).token;
  studentOf.clear();
  for (const [token, id] of [[st1, world.studentA1.id], [st2, world.studentA2.id], [stB, world.studentB1.id], [stRO, studentRO.id]]) studentOf.set(token, id);
});

const FIXED: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "메모", type: "text", required: true },
    { key: "note", label: "서술", type: "long_text" },
    { key: "score", label: "점수", type: "number", teacherOnly: true },
    { key: "old", label: "옛 열", type: "text", hidden: true },
  ],
};
const GROW: TemplateSchema = { ...FIXED, rowMode: "growable", rowCount: undefined };
const PORTFOLIO: TemplateSchema = { ...GROW, mode: "portfolio", columns: [{ key: "memo", label: "메모", type: "text" }, { key: "score", label: "점수", type: "number", teacherOnly: true }] };
const OBSERVATION: TemplateSchema = { ...FIXED, columns: [{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }] };

const seedTemplate = (courseId: string, schema: TemplateSchema = FIXED, over: { published?: boolean; archivedAt?: Date | null } = {}) =>
  db.sheetTemplate.create({
    data: { courseId, title: "표", mode: schema.mode, schemaJson: schema as never, version: schema.version, published: over.published ?? true, archivedAt: over.archivedAt ?? null },
  });
const seedEntry = (templateId: string, studentId: string, over: Partial<{ data: unknown; teacher: unknown; status: "empty" | "draft" | "submitted" | "graded"; score: number }> = {}) => {
  const status = over.status ?? "draft";
  const at = new Date();
  return db.sheetEntry.create({
    data: {
      templateId,
      studentId,
      status,
      dataJson: (over.data ?? (status === "empty" ? {} : { rows: [{ id: "r1", cells: { memo: "안녕" } }] })) as never,
      teacherJson: (over.teacher ?? {}) as never,
      score: over.score,
      lastSavedAt: status === "empty" ? null : at,
      submittedAt: status === "submitted" || status === "graded" ? at : null,
      gradedAt: status === "graded" ? at : null,
    },
  });
};

const cid = (c: { id: string } = world.courseA) => c.id;
const mine = (as: string | undefined, courseId = cid()) => call(mineGet, "GET", `/api/courses/${courseId}/entries/mine`, { as, params: { courseId } });
const first = (as: string | undefined, templateId: string, body: unknown, courseId = cid()) =>
  call(firstSavePost, "POST", `/api/courses/${courseId}/templates/${templateId}/entry`, { as, params: { courseId, templateId }, body });
const patch = (as: string | undefined, entryId: string, body: unknown, ifMatch: string | null = null, courseId = cid()) =>
  call(entryPatch, "PATCH", `/api/courses/${courseId}/entries/${entryId}`, { as, params: { courseId, entryId }, body, headers: ifMatch === null ? undefined : { "if-match": ifMatch } });
const submit = (as: string | undefined, entryId: string, ifMatch: string | null = null, courseId = cid()) =>
  call(submitPost, "POST", `/api/courses/${courseId}/entries/${entryId}/submit`, { as, params: { courseId, entryId }, empty: true, headers: ifMatch === null ? undefined : { "if-match": ifMatch } });
const reopen = (as: string | undefined, entryId: string, courseId = cid()) =>
  call(reopenPost, "POST", `/api/admin/courses/${courseId}/entries/${entryId}/reopen`, { as, params: { courseId, entryId }, empty: true });

const entryOf = async (res: Response) => (await json<{ entry: EntryView }>(res)).entry;
const cell = (rowId: string, key: string, value: unknown) => ({ rowId, key, value });
const cellsOf = (entry: EntryView) => Object.fromEntries(entry.data.rows.map((r) => [r.id, r.cells]));
const row = (id: string) => db.sheetEntry.findUniqueOrThrow({ where: { id } });

describe("내 엔트리 읽기 (GET entries/mine)", () => {
  it("listMyAssessments(학생 홈)는 내 강좌의 수행평가만 내 엔트리와 읽고, 닫힌 탭이면 비어 있다", async () => {
    const shown = await seedTemplate(cid());
    await seedTemplate(cid(), PORTFOLIO);
    await seedTemplate(world.courseB.id);
    const entries = await listMyAssessments(world.studentA1.id, cid(), []);
    expect(entries.map((e) => e.template.id)).toEqual([shown.id]);
    expect(await listMyAssessments(world.studentA1.id, cid(), ["assessment"])).toEqual([]);
  });

  it("게시·미보관·관찰기록 표가 아닌 템플릿만, 엔트리가 없으면 version 0의 empty. 학생용 schema에는 hidden·teacherOnly 열이 없다", async () => {
    const shown = await seedTemplate(cid());
    await seedTemplate(cid(), FIXED, { published: false });
    await seedTemplate(cid(), FIXED, { archivedAt: new Date() });
    await seedTemplate(cid(), OBSERVATION);
    await seedTemplate(world.courseB.id); // 다른 강좌
    const res = await mine(st1);
    expect(res.status).toBe(200);
    const { entries } = await json<{ entries: MyEntry[] }>(res);
    expect(entries).toHaveLength(1);
    expect(entries[0].template.id).toBe(shown.id);
    expect(entries[0].template.columns.map((c) => c.key)).toEqual(["memo", "note"]);
    expect(entries[0].entry).toMatchObject({ id: null, version: 0, status: "empty", data: { rows: [] }, teacher: {}, notes: [] });
    expect(await db.sheetEntry.count()).toBe(0); // GET은 쓰지 않는다
  });

  it("teacher는 teacher_json에 값이 있어도 항상 {}이고 숨긴 열 값도 주지 않는다. 남의 엔트리는 나오지 않는다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "내 것", old: "숨김" } }] }, teacher: { cells: { r1: { score: 9 } } } });
    await seedEntry(t.id, world.studentA2.id, { data: { rows: [{ id: "r1", cells: { memo: "남의 것" } }] } });
    const { entries } = await json<{ entries: MyEntry[] }>(await mine(st1));
    expect(entries[0].entry.teacher).toEqual({});
    expect(entries[0].entry.data.rows).toEqual([{ id: "r1", cells: { memo: "내 것" } }]);
    expect(JSON.stringify(entries)).not.toContain("남의 것");
    expect(JSON.stringify(entries)).not.toContain("score");
  });

  it("총점(score)은 어떤 상태에서도 학생 응답에 없다(결정 M)", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const e = await seedEntry(t.id, world.studentA1.id, { status: "graded", score: 87.5, teacher: { cells: { r1: { score: 87.5 } } } });
    const listed = JSON.stringify(await json(await mine(st1)));
    expect(listed).not.toMatch(/87\.5|"score"/);
    await reopen(sA, e.id);
    const written = await patch(st1, e.id, { cells: [cell("r1", "note", "x")] }, '"2"');
    expect(JSON.stringify(await json(written))).not.toMatch(/87\.5|"score"/);
    const stale = await patch(st1, e.id, { cells: [] }, '"1"');
    expect(JSON.stringify(await json(stale))).not.toMatch(/87\.5|"score"/);
  });

  it("셀 메모(결정 D): assessment는 graded일 때만, portfolio는 항상. teacherOnly·숨긴 열의 메모는 어느 경우에도 거른다", async () => {
    const assessment = await seedTemplate(cid());
    const portfolio = await seedTemplate(cid(), PORTFOLIO);
    const draft = await seedEntry(assessment.id, world.studentA1.id);
    const folio = await seedEntry(portfolio.id, world.studentA1.id);
    const note = (entryId: string, columnKey: string, body: string, rowId = "r1") =>
      db.cellNote.create({ data: { entryId, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId, columnKey, body } });
    await note(draft.id, "memo", "채점 전 의견");
    await note(folio.id, "memo", "포트폴리오 의견");
    await note(folio.id, "score", "점수 메모");
    await note(folio.id, "old", "옛 열 메모");
    const notesOf = async () => Object.fromEntries((await json<{ entries: MyEntry[] }>(await mine(st1))).entries.map((e) => [e.template.id, e.entry.notes.map((n) => n.body)]));
    expect(await notesOf()).toEqual({ [assessment.id]: [], [portfolio.id]: ["포트폴리오 의견"] });
    await db.sheetEntry.update({ where: { id: draft.id }, data: { status: "graded", submittedAt: new Date(), gradedAt: new Date() } });
    expect((await notesOf())[assessment.id]).toEqual(["채점 전 의견"]);
    // 재작성 허용으로 draft로 돌아가면 다시 숨긴다(결정 D와 재작성 허용)
    expect((await entryOf(await reopen(sA, draft.id))).status).toBe("draft");
    expect((await notesOf())[assessment.id]).toEqual([]);
  });
});

describe("권한", () => {
  it("무세션 401, 교사 세션 403(학생 라우트), 다른 강좌 학생 403", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const before = await dbSnapshot();
    const routes: [string, (as: string | undefined) => Promise<Response>][] = [
      ["mine", (as) => mine(as)],
      ["첫 저장", (as) => first(as, t.id, { cells: [] })],
      ["PATCH", (as) => patch(as, e.id, { cells: [] }, '"1"')],
      ["제출", (as) => submit(as, e.id)],
    ];
    for (const [name, run] of routes) {
      expect((await run(undefined)).status, `무세션 ${name}`).toBe(401);
      expect((await run(sA)).status, `교사 ${name}`).toBe(403);
      expect((await run(stB)).status, `다른 강좌 학생 ${name}`).toBe(403);
    }
    expect(await dbSnapshot()).toBe(before);
  });

  it("다른 학생의 엔트리는 PATCH·제출 모두 403이고 DB가 바뀌지 않는다(닫힌 시간에도 423이 아니라 403)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const before = await dbSnapshot();
    expect((await patch(st2, e.id, { cells: [cell("r1", "memo", "가로채기")] }, '"1"')).status).toBe(403);
    expect((await submit(st2, e.id)).status).toBe(403);
    access.open = false;
    const closed = await patch(st2, e.id, { cells: [] }, '"1"');
    expect(closed.status).toBe(403);
    expect(await errorCode(closed)).toBe("forbidden");
    expect((await submit(st2, e.id)).status).toBe(403);
    expect(await dbSnapshot()).toBe(before);
    expect(access.calls).toEqual([]); // 소유자 조회가 isOpen보다 앞이다
  });

  it("다른 교사·학생·무세션의 재작성 허용은 거부되고, 소유 교사는 닫힌 시간에도 허용한다(isOpen을 부르지 않는다)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    await expectOtherTeacherForbidden(
      [{ name: "재작성 허용", handler: reopenPost, method: "POST", path: `/api/admin/courses/${cid()}/entries/${e.id}/reopen`, params: { courseId: cid(), entryId: e.id }, empty: true }],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    expect((await row(e.id)).status).toBe("draft"); // 양성 대조(소유 교사)가 실제로 반영했다
    await db.sheetEntry.update({ where: { id: e.id }, data: { status: "submitted", submittedAt: new Date() } });
    const before = await dbSnapshot();
    expect((await reopen(st1, e.id)).status).toBe(403);
    expect((await reopen(undefined, e.id)).status).toBe(401);
    expect(await dbSnapshot()).toBe(before);
    access.open = false;
    expect((await reopen(sA, e.id)).status).toBe(200);
    expect(access.calls).toEqual([]);
  });

  it("교사 B가 자기 강좌 경로에 A 강좌의 엔트리 id를 넣어도 403이다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const before = await dbSnapshot();
    expect((await reopen(sB, e.id, world.courseB.id)).status).toBe(403);
    expect(await dbSnapshot()).toBe(before);
  });
});

describe("시간대(isOpen) 연결", () => {
  it("쓰기 라우트는 템플릿 mode를 tab으로 isOpen을 부르고, 닫혀 있으면 423이며 DB를 바꾸지 않는다", async () => {
    const a = await seedTemplate(cid());
    const p = await seedTemplate(cid(), PORTFOLIO);
    const ea = await seedEntry(a.id, world.studentA1.id);
    const before = await dbSnapshot();
    access.open = false;
    for (const res of [await first(st1, p.id, { cells: [] }), await patch(st1, ea.id, { cells: [] }, '"1"'), await submit(st1, ea.id)]) {
      expect(res.status).toBe(423);
      expect(await errorCode(res)).toBe("closed");
    }
    expect(await dbSnapshot()).toBe(before);
    expect(access.calls.map(([courseId, tab]) => [courseId, tab])).toEqual([[cid(), "portfolio"], [cid(), "assessment"], [cid(), "assessment"]]);
    expect((await mine(st1)).status).toBe(200); // 읽기는 시간과 무관하다
  });
});

describe("첫 저장 (POST templates/:templateId/entry)", () => {
  it("draft·version 1로 만들고 ETag를 준다. teacher는 {}", async () => {
    const t = await seedTemplate(cid());
    const res = await first(st1, t.id, { cells: [cell("r1", "memo", "첫 글")] });
    expect(res.status).toBe(201);
    expect(res.headers.get("etag")).toBe('"1"');
    const entry = await entryOf(res);
    expect(entry).toMatchObject({ version: 1, status: "draft", teacher: {} });
    expect(cellsOf(entry)).toEqual({ r1: { memo: "첫 글" } });
    const saved = await row(entry.id!);
    expect(saved).toMatchObject({ studentId: world.studentA1.id, templateId: t.id, version: 1, status: "draft" });
    expect(saved.lastSavedAt).not.toBeNull();
    expect(await db.sheetEntryVersion.count()).toBe(0); // 첫 저장은 스냅숏을 남기지 않는다
  });

  it("이미 있으면 409 version_conflict와 현재 엔트리(id 포함, teacher {})", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { teacher: { cells: { r1: { score: 7 } } } });
    const res = await first(st1, t.id, { cells: [cell("r1", "memo", "다시")] });
    expect(res.status).toBe(409);
    expect(await errorCode(res.clone())).toBe("version_conflict");
    const { current } = await json<{ current: EntryView }>(res);
    expect(current).toMatchObject({ id: e.id, version: 1, status: "draft", teacher: {} });
    expect(cellsOf(current)).toEqual({ r1: { memo: "안녕" } });
    expect((await row(e.id)).dataJson).toEqual({ rows: [{ id: "r1", cells: { memo: "안녕" } }] });
  });

  it("같은 학생의 동시 첫 저장 둘 중 하나만 만들고 다른 하나는 409", async () => {
    const t = await seedTemplate(cid());
    const results = await Promise.all([first(st1, t.id, { cells: [cell("r1", "memo", "가")] }), first(st1, t.id, { cells: [cell("r1", "memo", "나")] })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.sheetEntry.count()).toBe(1);
    const loser = results.find((r) => r.status === 409)!;
    expect((await json<{ current: EntryView }>(loser)).current.version).toBe(1);
  });

  it("템플릿 행을 FOR UPDATE로 잡은 수정이 끝나기를 기다렸다가 새 상태로 검사한다(게시 취소 뒤라 403, 엔트리 없음)", async () => {
    const t = await seedTemplate(cid());
    let saving!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      saving = first(st1, t.id, { cells: [cell("r1", "memo", "경합")] });
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_templates%FOR KEY SHARE%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("첫 저장이 템플릿 잠금을 기다리지 않는다(잠금이 트랜잭션 첫머리에 있어야 한다)");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await db.sheetEntry.count()).toBe(0);
      await tx.sheetTemplate.update({ where: { id: t.id }, data: { published: false } });
    });
    expect((await saving).status).toBe(403);
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("템플릿 삭제를 기다리다 템플릿이 사라지면 403이다", async () => {
    const t = await seedTemplate(cid());
    let saving!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      saving = first(st1, t.id, { cells: [] });
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_templates%FOR KEY SHARE%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("첫 저장이 템플릿 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.sheetTemplate.delete({ where: { id: t.id } });
    });
    expect((await saving).status).toBe(403);
  });

  it("내용이 없는 첫 저장은 엔트리를 만들지 않고 200으로 version 0의 empty를 돌려준다", async () => {
    const t = await seedTemplate(cid());
    for (const body of [{ cells: [] }, { cells: [cell("r1", "memo", null)] }]) {
      const res = await first(st1, t.id, body);
      expect(res.status).toBe(200);
      expect(await entryOf(res)).toMatchObject({ id: null, version: 0, status: "empty", data: { rows: [] } });
    }
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("엔트리가 이미 있으면 내용 없는 첫 저장도 409 version_conflict와 current", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const res = await first(st1, t.id, { cells: [] });
    expect(res.status).toBe(409);
    expect(await errorCode(res.clone())).toBe("version_conflict");
    expect((await json<{ current: EntryView }>(res)).current).toMatchObject({ id: e.id, version: 1 });
  });

  it("락을 기다리는 동안 템플릿 mode가 바뀌면 409 template_stale(current 없음)이고 엔트리를 만들지 않는다", async () => {
    const t = await seedTemplate(cid());
    let saving!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      saving = first(st1, t.id, { cells: [cell("r1", "memo", "경합")] });
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_templates%FOR KEY SHARE%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("첫 저장이 템플릿 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.sheetTemplate.update({ where: { id: t.id }, data: { mode: "portfolio", schemaJson: PORTFOLIO as never } });
    });
    const res = await saving;
    expect(res.status).toBe(409);
    expect(await errorCode(res.clone())).toBe("template_stale");
    expect(await json<Record<string, unknown>>(res)).not.toHaveProperty("current");
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("미게시·보관·관찰기록 표·다른 강좌 템플릿·없는 템플릿은 같은 403이고 행을 만들지 않는다", async () => {
    const unpublished = await seedTemplate(cid(), FIXED, { published: false });
    const archived = await seedTemplate(cid(), FIXED, { archivedAt: new Date() });
    const observation = await seedTemplate(cid(), OBSERVATION);
    const foreign = await seedTemplate(world.courseB.id);
    access.open = false; // 닫힌 시간에도 423이 아니라 403(존재가 새지 않는다)
    for (const id of [unpublished.id, archived.id, observation.id, foreign.id, crypto.randomUUID(), "not-a-uuid"]) {
      const res = await first(st1, id, { cells: [] });
      expect(res.status, id).toBe(403);
      expect(await errorCode(res), id).toBe("forbidden");
    }
    expect(await db.sheetEntry.count()).toBe(0);
    expect(access.calls).toEqual([]);
  });

  it("teacherOnly 열 쓰기는 403, 숨긴·모르는 열·형식이 틀린 값·잘못된 행 id는 400이고 행을 만들지 않는다. 형식 오류가 403보다 먼저다", async () => {
    const t = await seedTemplate(cid());
    const cases: [string, unknown, number, string][] = [
      ["teacherOnly", { cells: [cell("r1", "score", 5)] }, 403, "teacher_only_column"],
      ["숨긴 열", { cells: [cell("r1", "old", "x")] }, 400, "invalid_request"],
      ["모르는 열", { cells: [cell("r1", "zzz", "x")] }, 400, "invalid_request"],
      ["값 형식", { cells: [cell("r1", "memo", 5)] }, 400, "invalid_request"],
      ["고정 행 범위 밖", { cells: [cell("r3", "memo", "x")] }, 400, "invalid_request"],
      ["고정 행의 행 연산", { cells: [], rows: { add: [{ id: "r9" }] } }, 400, "rows_not_allowed"],
      ["형식 + teacherOnly 동시", { cells: [cell("r1", "score", 5), cell("r1", "memo", 5)] }, 400, "invalid_request"],
      ["value 없음", { cells: [{ rowId: "r1", key: "memo" }] }, 400, "invalid_request"],
      ["알 수 없는 최상위 항목", { cells: [], extra: 1 }, 400, "invalid_request"],
    ];
    for (const [name, body, status, code] of cases) {
      const res = await first(st1, t.id, body);
      expect(res.status, name).toBe(status);
      expect(await errorCode(res), name).toBe(code);
    }
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("읽기 전용 학년도는 409 read_only, 읽기는 200", async () => {
    const t = await seedTemplate(courseRO.id);
    const res = await first(stRO, t.id, { cells: [cell("r1", "memo", "x")] }, courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    expect(await db.sheetEntry.count()).toBe(0);
    expect((await mine(stRO, courseRO.id)).status).toBe(200);
  });
});

describe("자동 저장 (PATCH entries/:entryId)", () => {
  it("If-Match가 없거나 모양이 틀리면 400 if_match_required이고 쓰지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    for (const header of [null, "1", '"abc"', 'W/"1"', '"1", "2"', '""']) {
      const res = await patch(st1, e.id, { cells: [cell("r1", "memo", "새 값")] }, header);
      expect(res.status, String(header)).toBe(400);
      expect(await errorCode(res), String(header)).toBe("if_match_required");
    }
    expect((await row(e.id)).version).toBe(1);
  });

  it("바뀐 셀만 반영하고 version을 올리며 ETag를 준다. 같은 값 재전송은 version을 올리지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const res = await patch(st1, e.id, { cells: [cell("r1", "note", "서술"), cell("r2", "memo", "둘째")] }, '"1"');
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    const entry = await entryOf(res);
    expect(entry.version).toBe(2);
    expect(cellsOf(entry)).toEqual({ r1: { memo: "안녕", note: "서술" }, r2: { memo: "둘째" } });
    expect(entry.data.rows.map((r) => r.id)).toEqual(["r1", "r2"]);

    const same = await patch(st1, e.id, { cells: [cell("r2", "memo", "둘째")] }, '"2"');
    expect(same.status).toBe(200);
    expect((await entryOf(same)).version).toBe(2);
    expect((await row(e.id)).version).toBe(2);

    const cleared = await entryOf(await patch(st1, e.id, { cells: [cell("r2", "memo", null)] }, '"2"'));
    expect(cleared.version).toBe(3);
    expect(cellsOf(cleared)).toEqual({ r1: { memo: "안녕", note: "서술" } }); // 값이 없는 고정 행은 data에서 빠진다
  });

  it("empty 행은 첫 변경에서 draft가 된다(교사가 만든 빈 행)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "empty" });
    const res = await patch(st1, e.id, { cells: [cell("r1", "memo", "처음")] }, '"1"');
    const entry = await entryOf(res);
    expect(entry).toMatchObject({ status: "draft", version: 2 });
    expect((await row(e.id)).lastSavedAt).not.toBeNull();
  });

  it("버전이 다르면 409 version_conflict와 current(id·version·status·data·teacher {}). 아무것도 쓰지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { teacher: { cells: { r1: { score: 8 } } } });
    await patch(st1, e.id, { cells: [cell("r1", "note", "다른 기기")] }, '"1"'); // version 2
    const before = await dbSnapshot();
    const res = await patch(st1, e.id, { cells: [cell("r1", "memo", "낡은 변경")] }, '"1"');
    expect(res.status).toBe(409);
    expect(await errorCode(res.clone())).toBe("version_conflict");
    const { current } = await json<{ current: EntryView }>(res);
    expect(current).toMatchObject({ id: e.id, version: 2, status: "draft", teacher: {} });
    expect(cellsOf(current)).toEqual({ r1: { memo: "안녕", note: "다른 기기" } });
    expect(JSON.stringify(current)).not.toContain("score");
    expect(await dbSnapshot()).toBe(before);
    // current 위에 다시 적용해 재전송하면 성공한다(병합 규칙)
    expect((await patch(st1, e.id, { cells: [cell("r1", "memo", "낡은 변경")] }, '"2"')).status).toBe(200);
  });

  it("동시에 같은 버전으로 보낸 두 PATCH 중 하나만 반영된다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const results = await Promise.all([patch(st1, e.id, { cells: [cell("r1", "memo", "가")] }, '"1"'), patch(st1, e.id, { cells: [cell("r1", "note", "나")] }, '"1"')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await row(e.id)).version).toBe(2);
  });

  it("teacherOnly 열은 403, 숨긴·모르는 열·잘못된 값은 400이다(teacher_json은 그대로)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { teacher: { cells: { r1: { score: 3 } } } });
    const attempt = async (cells: unknown[]) => patch(st1, e.id, { cells }, '"1"');
    const teacherOnly = await attempt([cell("r1", "score", 99)]);
    expect(teacherOnly.status).toBe(403);
    expect(await errorCode(teacherOnly)).toBe("teacher_only_column");
    expect((await attempt([cell("r1", "old", "x")])).status).toBe(400);
    expect((await attempt([cell("r1", "nope", "x")])).status).toBe(400);
    expect((await attempt([cell("r1", "memo", 1)])).status).toBe(400);
    expect((await attempt([cell("r1", "memo", "x".repeat(501))])).status).toBe(400);
    expect((await attempt([cell("__proto__", "memo", "x")])).status).toBe(400);
    const saved = await row(e.id);
    expect(saved.version).toBe(1);
    expect(saved.teacherJson).toEqual({ cells: { r1: { score: 3 } } });
  });

  it("가변 행: 추가·삭제·정렬은 멱등이고, 고정 행 연산은 400", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [] } });
    let version = 1;
    const send = async (body: unknown) => {
      const res = await patch(st1, e.id, body, `"${version}"`);
      expect(res.status, JSON.stringify(body)).toBe(200);
      const entry = await entryOf(res);
      version = entry.version;
      return entry;
    };
    const added = await send({ cells: [], rows: { add: [{ id: "a" }, { id: "b" }, { id: "c" }] } });
    expect(added.data.rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    const again = await send({ cells: [], rows: { add: [{ id: "a" }] } }); // 이미 있는 id 추가는 건너뜀
    expect(again.version).toBe(added.version);
    const written = await send({ cells: [cell("b", "memo", "둘째")] });
    expect(written.version).toBe(added.version + 1);
    const ordered = await send({ cells: [], rows: { order: ["c", "a", "zzz"] } }); // 없는 id는 무시, 나머지(b)는 뒤에
    expect(ordered.data.rows.map((r) => r.id)).toEqual(["c", "a", "b"]);
    const removed = await send({ cells: [], rows: { remove: ["a", "nothing"] } });
    expect(removed.data.rows.map((r) => r.id)).toEqual(["c", "b"]);
    const noop = await send({ cells: [], rows: { remove: ["nothing"] } }); // 없는 id 삭제는 건너뜀
    expect(noop.version).toBe(removed.version);
    // 셀을 쓰면 없는 행이 만들어진다(409 뒤 재적용 때 자기 변경이 이긴다)
    const created = await send({ cells: [cell("d", "memo", "새 행")] });
    expect(created.data.rows.map((r) => r.id)).toEqual(["c", "b", "d"]);
    // 행 id 형식
    expect((await patch(st1, e.id, { cells: [], rows: { add: [{ id: "bad id" }] } }, `"${version}"`)).status).toBe(400);
    expect((await patch(st1, e.id, { cells: [], rows: { add: [{ id: "x".repeat(41) }] } }, `"${version}"`)).status).toBe(400);

    const fixed = await seedTemplate(cid(), FIXED);
    const fe = await seedEntry(fixed.id, world.studentA1.id);
    for (const rows of [{ add: [{ id: "r1" }] }, { remove: ["r1"] }, { order: ["r2", "r1"] }]) {
      const res = await patch(st1, fe.id, { cells: [], rows }, '"1"');
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("rows_not_allowed");
    }
  });

  it("data_json이 1MiB를 넘기는 변경은 413 entry_too_large이고 쓰지 않는다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [] } });
    const text = "가".repeat(3000); // 3바이트 문자 3000자 = 9000바이트
    const big = Array.from({ length: 110 }, (_, i) => cell(`r${i}`, "note", text));
    const ok = await patch(st1, e.id, { cells: big }, '"1"');
    expect(ok.status).toBe(200); // 약 0.99MB
    const res = await patch(st1, e.id, { cells: Array.from({ length: 10 }, (_, i) => cell(`s${i}`, "note", text)) }, '"2"');
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe("entry_too_large");
    expect((await row(e.id)).version).toBe(2);
  });

  it("가변 행은 500개까지(사용자 결정 N), 넘으면 400 too_many_rows이고 쓰지 않는다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [] } });
    const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `g${from + i}` }));
    expect((await patch(st1, e.id, { cells: [], rows: { add: ids(0, 500) } }, '"1"')).status).toBe(200);
    const res = await patch(st1, e.id, { cells: [], rows: { add: ids(500, 501) } }, '"2"');
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("too_many_rows");
    expect((await row(e.id)).version).toBe(2);
    const firstSave = await first(st2, t.id, { cells: [], rows: { add: ids(0, 501) } });
    expect(firstSave.status).toBe(400);
    expect(await db.sheetEntry.count({ where: { studentId: world.studentA2.id } })).toBe(0);
  });

  it("제출·채점된 엔트리의 쓰기는 403 entry_locked", async () => {
    const t = await seedTemplate(cid());
    for (const status of ["submitted", "graded"] as const) {
      const e = await seedEntry(t.id, status === "submitted" ? world.studentA1.id : world.studentA2.id, { status });
      const session = status === "submitted" ? st1 : st2;
      const res = await patch(session, e.id, { cells: [cell("r1", "memo", "고치기")] }, '"1"');
      expect(res.status, status).toBe(403);
      expect(await errorCode(res), status).toBe("entry_locked");
      expect((await row(e.id)).version).toBe(1);
    }
  });

  it("미게시·보관·관찰기록 표로 바뀐 템플릿의 엔트리는 403", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    for (const data of [{ published: false }, { published: true, archivedAt: new Date() }]) {
      await db.sheetTemplate.update({ where: { id: t.id }, data });
      expect((await patch(st1, e.id, { cells: [cell("r1", "memo", "x")] }, '"1"')).status).toBe(403);
    }
    const obs = await seedTemplate(cid(), OBSERVATION);
    const oe = await seedEntry(obs.id, world.studentA1.id, { status: "empty" });
    expect((await patch(st1, oe.id, { cells: [] }, '"1"')).status).toBe(403);
    expect((await submit(st1, oe.id)).status).toBe(403);
  });

  it("읽기 전용 학년도는 409 read_only이고 쓰지 않는다. 형식 오류(400)가 먼저, 버전 409는 그다음이다", async () => {
    const t = await seedTemplate(courseRO.id);
    const e = await seedEntry(t.id, studentRO.id);
    const ro = await patch(stRO, e.id, { cells: [cell("r1", "memo", "x")] }, '"1"', courseRO.id);
    expect(ro.status).toBe(409);
    expect(await errorCode(ro)).toBe("read_only");
    const bad = await patch(stRO, e.id, { cells: [cell("r1", "memo", 5)] }, '"1"', courseRO.id);
    expect(bad.status).toBe(400);
    const stale = await patch(stRO, e.id, { cells: [cell("r1", "memo", "x")] }, '"9"', courseRO.id);
    expect(await errorCode(stale)).toBe("read_only"); // 읽기 전용(⑦)이 버전(⑧)보다 먼저
    expect((await row(e.id)).version).toBe(1);
  });

  it("다른 사이트 출처의 요청은 거부한다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const res = await call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${e.id}`, { as: st1, params: { courseId: cid(), entryId: e.id }, body: { cells: [] }, headers: { "if-match": '"1"' }, origin: "https://evil.test" });
    expect(res.status).toBe(403);
  });
});

describe("제출 (POST entries/:entryId/submit)", () => {
  it("draft → submitted: submitted_at·version+1·submit 스냅숏·audit(학생 번호만, 이름 없음)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "a" } }, { id: "r2", cells: { memo: "b" } }] }, teacher: { cells: { r1: { score: 2 } } } });
    const res = await submit(st1, e.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    const entry = await entryOf(res);
    expect(entry).toMatchObject({ status: "submitted", version: 2, teacher: {} });
    expect(entry.submittedAt).not.toBeNull();
    const saved = await row(e.id);
    expect(saved.submittedAt).not.toBeNull();
    const snaps = await db.sheetEntryVersion.findMany({ where: { entryId: e.id } });
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ reason: "submit", version: 2, status: "submitted", studentId: world.studentA1.id });
    expect(snaps[0].dataJson).toEqual(saved.dataJson);
    expect(snaps[0].teacherJson).toEqual(saved.teacherJson);
    expect(snaps[0].submittedAt).toEqual(saved.submittedAt);
    const audit = await db.auditLog.findMany({ where: { action: "sheet.submit" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "student", actorId: world.studentA1.id, courseId: cid(), target: e.id });
    expect(audit[0].meta).toEqual({ templateId: t.id, studentNumber: world.studentA1.number });
    expect(JSON.stringify(audit[0])).not.toContain(world.studentA1.name!);
    // 제출 뒤 쓰기·재제출 403
    expect((await patch(st1, e.id, { cells: [cell("r1", "memo", "x")] }, '"2"')).status).toBe(403);
    const again = await submit(st1, e.id);
    expect(again.status).toBe(403);
    expect(await errorCode(again)).toBe("entry_locked");
  });

  it("저장한 적 없는 empty는 400 entry_empty, portfolio는 400 not_submittable", async () => {
    const t = await seedTemplate(cid());
    const empty = await seedEntry(t.id, world.studentA1.id, { status: "empty" });
    const res = await submit(st1, empty.id);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("entry_empty");
    const p = await seedTemplate(cid(), PORTFOLIO);
    const pe = await seedEntry(p.id, world.studentA1.id);
    const pr = await submit(st1, pe.id);
    expect(pr.status).toBe(400);
    expect(await errorCode(pr)).toBe("not_submittable");
    expect((await row(pe.id)).status).toBe("draft");
  });

  it("필수 열이 비면 400 required_missing과 빠진 목록(고정 행: 값 없는 행도, 가변 행 0개: 행 없음 분기)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id); // r1만 채움, r2 없음
    const res = await submit(st1, e.id);
    expect(res.status).toBe(400);
    expect(await errorCode(res.clone())).toBe("required_missing");
    expect((await json<{ missing: { rowId: string | null; key: string | null }[] }>(res)).missing).toMatchObject([{ rowId: "r2", key: "memo" }]);

    const g = await seedTemplate(cid(), GROW);
    const ge = await seedEntry(g.id, world.studentA1.id, { data: { rows: [] } });
    const gr = await submit(st1, ge.id);
    expect(gr.status).toBe(400);
    expect((await json<{ missing: { rowId: string | null; key: string | null; label: string | null }[] }>(gr)).missing).toEqual([expect.objectContaining({ rowId: null, key: null, label: null })]);
    expect((await row(e.id)).status).toBe("draft");
    expect(await db.sheetEntryVersion.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: "sheet.submit" } })).toBe(0);
  });

  it("If-Match를 보내면 그 버전과 같을 때만 제출한다. 읽기 전용 학년도는 409", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const e = await seedEntry(t.id, world.studentA1.id);
    expect((await submit(st1, e.id, '"7"')).status).toBe(409);
    expect((await row(e.id)).status).toBe("draft");
    expect((await submit(st1, e.id, '"1"')).status).toBe(200);

    const ro = await seedTemplate(courseRO.id, { ...FIXED, rowCount: 1 });
    const roEntry = await seedEntry(ro.id, studentRO.id);
    const res = await submit(stRO, roEntry.id, null, courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
  });

  it("시스템이 대신 제출하는 경로는 없다: 저장·시간 경과·읽기 어느 것도 draft를 submitted로 바꾸지 않는다", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const e = await seedEntry(t.id, world.studentA1.id);
    await patch(st1, e.id, { cells: [cell("r1", "note", "x")] }, '"1"');
    await mine(st1);
    await saveEntryChanges({ studentId: world.studentA1.id, courseId: cid() }, e.id, 2, { cells: [cell("r1", "note", "y")], rows: { add: [], remove: [], order: [] } }, new Date(Date.now() + 365 * 86_400_000));
    expect((await row(e.id)).status).toBe("draft");
    expect(await db.auditLog.count({ where: { action: "sheet.submit" } })).toBe(0);
  });
});

describe("재작성 허용 (POST admin/…/entries/:entryId/reopen)", () => {
  it("submitted → draft: 시각 지움·reopened_at·version+1·reopen 스냅숏(직후 상태)·audit. 학생 입력·교사 값·점수는 그대로, 학생이 다시 쓸 수 있다", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted", teacher: { cells: { r1: { score: 4 } } }, score: 4 });
    const res = await reopen(sA, e.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    expect((await json<{ entry: { status: string; version: number } }>(res)).entry).toMatchObject({ status: "draft", version: 2 });
    const saved = await row(e.id);
    expect(saved).toMatchObject({ status: "draft", version: 2, submittedAt: null, gradedAt: null });
    expect(saved.reopenedAt).not.toBeNull();
    expect(Number(saved.score)).toBe(4);
    expect(saved.teacherJson).toEqual({ cells: { r1: { score: 4 } } });
    const snaps = await db.sheetEntryVersion.findMany({ where: { entryId: e.id } });
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ reason: "reopen", version: 2, status: "draft", submittedAt: null, gradedAt: null });
    expect(snaps[0].teacherJson).toEqual({ cells: { r1: { score: 4 } } });
    const audit = await db.auditLog.findMany({ where: { action: "sheet.reopen" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: cid(), target: e.id });
    expect(audit[0].meta).toEqual({ templateId: t.id, studentNumber: world.studentA1.number });
    expect(JSON.stringify(audit[0])).not.toContain(world.studentA1.name!);

    expect((await patch(st1, e.id, { cells: [cell("r1", "memo", "고침")] }, '"2"')).status).toBe(200);
    expect((await submit(st1, e.id)).status).toBe(200); // 다시 제출할 수 있다
    expect(await db.sheetEntryVersion.count({ where: { entryId: e.id, reason: "submit" } })).toBe(1);
  });

  it("graded도 draft로 돌아간다. 관찰기록 표의 기록 완료도 같다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "graded", score: 10 });
    expect((await reopen(sA, e.id)).status).toBe(200);
    expect(await row(e.id)).toMatchObject({ status: "draft", gradedAt: null, submittedAt: null });
    const obs = await seedTemplate(cid(), OBSERVATION);
    const oe = await seedEntry(obs.id, world.studentA1.id, { status: "graded", data: {} });
    expect((await reopen(sA, oe.id)).status).toBe(200);
    expect((await row(oe.id)).status).toBe("draft");
  });

  it("draft·empty는 409 not_reopenable, 읽기 전용 학년도는 409 read_only이고 아무것도 쓰지 않는다", async () => {
    const t = await seedTemplate(cid());
    const draft = await seedEntry(t.id, world.studentA1.id);
    const empty = await seedEntry(t.id, world.studentA2.id, { status: "empty" });
    const ro = await seedEntry((await seedTemplate(courseRO.id)).id, studentRO.id, { status: "submitted" });
    const before = await dbSnapshot();
    for (const id of [draft.id, empty.id]) {
      const res = await reopen(sA, id);
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("not_reopenable");
    }
    const res = await reopen(sA, ro.id, courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    expect(await dbSnapshot()).toBe(before);
  });
});

describe("스냅숏 (periodic·submit·reopen)", () => {
  const T0 = new Date("2030-03-04T01:00:00.000Z");
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const none = { cells: [], rows: { add: [], remove: [], order: [] } };
  const write = (value: string) => ({ ...none, cells: [cell("r1", "note", value)] });
  const scope = () => ({ studentId: world.studentA1.id, courseId: cid() });

  it("마지막 스냅숏에서 10분 이상 지난 자동 저장에서만 periodic을 남긴다(내용이 바뀐 쓰기만)", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const created = await createFirstEntry(scope(), t.id, "assessment", write("v1"), T0);
    const id = created.id!;
    const periodic = () => db.sheetEntryVersion.findMany({ where: { entryId: id, reason: "periodic" }, orderBy: { version: "asc" } });
    await saveEntryChanges(scope(), id, 1, write("v2"), at(PERIODIC_SNAPSHOT_MS - 1));
    expect(await periodic()).toHaveLength(0); // 9분 59.999초
    await saveEntryChanges(scope(), id, 2, write("v3"), at(PERIODIC_SNAPSHOT_MS));
    const [snap] = await periodic();
    expect(snap).toMatchObject({ version: 3, status: "draft", studentId: world.studentA1.id });
    expect((snap.dataJson as { rows: { cells: { note: string } }[] }).rows[0].cells.note).toBe("v3"); // 쓰기 직후 상태
    await saveEntryChanges(scope(), id, 3, write("v4"), at(PERIODIC_SNAPSHOT_MS + 60_000)); // 마지막 스냅숏에서 1분
    await saveEntryChanges(scope(), id, 4, write("v4"), at(2 * PERIODIC_SNAPSHOT_MS + 60_000)); // 같은 값 재전송: 쓰지 않는다
    expect(await periodic()).toHaveLength(1);
    await saveEntryChanges(scope(), id, 4, write("v5"), at(2 * PERIODIC_SNAPSHOT_MS));
    expect(await periodic()).toHaveLength(2);
  });

  it("periodic은 엔트리별 최근 50개만 남기고 submit·reopen 스냅숏은 지우지 않는다. 다른 엔트리는 건드리지 않는다", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const other = await seedEntry(t.id, world.studentA2.id);
    await db.sheetEntryVersion.create({ data: { entryId: other.id, studentId: world.studentA2.id, version: 99, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } });
    const id = (await createFirstEntry(scope(), t.id, "assessment", write("v0"), T0)).id!;
    let version = 1;
    let clock = 0;
    const periodicWrite = async (n: number) => {
      clock += PERIODIC_SNAPSHOT_MS;
      await saveEntryChanges(scope(), id, version, write(`v${n}`), at(clock));
      version += 1;
    };
    for (let n = 1; n <= 3; n++) await periodicWrite(n);
    const row1 = await row(id);
    await db.sheetEntry.update({ where: { id }, data: { status: "draft" } });
    await db.sheetEntryVersion.createMany({
      data: [
        { entryId: id, studentId: world.studentA1.id, version: 1000, dataJson: row1.dataJson as never, teacherJson: {}, status: "submitted", reason: "submit", submittedAt: T0 },
        { entryId: id, studentId: world.studentA1.id, version: 1001, dataJson: row1.dataJson as never, teacherJson: {}, status: "draft", reason: "reopen" },
      ],
    });
    for (let n = 4; n <= PERIODIC_SNAPSHOT_KEEP + 9; n++) await periodicWrite(n);
    const periodic = await db.sheetEntryVersion.findMany({ where: { entryId: id, reason: "periodic" }, orderBy: { version: "asc" }, select: { version: true } });
    expect(periodic).toHaveLength(PERIODIC_SNAPSHOT_KEEP);
    expect(periodic[periodic.length - 1].version).toBe(version); // 최신이 남고 오래된 것이 지워진다
    expect(await db.sheetEntryVersion.count({ where: { entryId: id, reason: { in: ["submit", "reopen"] } } })).toBe(2);
    expect(await db.sheetEntryVersion.count({ where: { entryId: other.id } })).toBe(1);
  });

  it("제출은 같은 트랜잭션에서 submit 스냅숏(version 2)을 남긴다(첫 저장과 같은 시각이라 periodic은 없다)", async () => {
    const t = await seedTemplate(cid(), { ...FIXED, rowCount: 1 });
    const id = (await createFirstEntry(scope(), t.id, "assessment", { ...write("v1"), cells: [cell("r1", "memo", "m"), cell("r1", "note", "v1")] }, T0)).id!;
    await submitEntry(scope(), id, null, at(1000));
    expect(await db.sheetEntryVersion.findMany({ where: { entryId: id }, select: { reason: true, version: true } })).toEqual([{ reason: "submit", version: 2 }]);
  });
});

describe("기대 학생 헤더 (X-Student-Id, ADR 0022 2절 M1)", () => {
  const BODY = { cells: [cell("r1", "memo", "A의 값")] };

  it("세션의 학생과 다른 값이면 409 session_changed이고 아무것도 쓰지 않는다(첫 저장·PATCH·제출)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const wrong = { "x-student-id": world.studentA2.id };

    const firstRes = await rawCall(firstSavePost, "POST", `/api/courses/${cid()}/templates/${t.id}/entry`, { as: st2, params: { courseId: cid(), templateId: t.id }, body: BODY, headers: { "x-student-id": world.studentA1.id } });
    expect(firstRes.status).toBe(409);
    expect(await errorCode(firstRes)).toBe("session_changed");
    expect(await db.sheetEntry.count({ where: { templateId: t.id, studentId: world.studentA2.id } })).toBe(0);

    const patchRes = await rawCall(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${e.id}`, { as: st1, params: { courseId: cid(), entryId: e.id }, body: BODY, headers: { ...wrong, "if-match": '"1"' } });
    expect(patchRes.status).toBe(409);
    expect(await errorCode(patchRes)).toBe("session_changed");
    expect(await row(e.id)).toMatchObject({ version: 1, status: "draft" });

    const submitRes = await rawCall(submitPost, "POST", `/api/courses/${cid()}/entries/${e.id}/submit`, { as: st1, params: { courseId: cid(), entryId: e.id }, empty: true, headers: wrong });
    expect(submitRes.status).toBe(409);
    expect(await errorCode(submitRes)).toBe("session_changed");
    expect(await row(e.id)).toMatchObject({ version: 1, status: "draft" });
  });

  it("entries/mine도 다른 학생 값이면 409이고 엔트리를 주지 않는다", async () => {
    await seedTemplate(cid());
    const res = await rawCall(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() }, headers: { "x-student-id": world.studentA2.id } });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain("entries"); // 오류 본문뿐, 엔트리 목록이 아니다
  });

  it("헤더가 없으면 400 student_id_required이고 아무것도 쓰지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const calls = [
      rawCall(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } }),
      rawCall(firstSavePost, "POST", `/api/courses/${cid()}/templates/${t.id}/entry`, { as: st2, params: { courseId: cid(), templateId: t.id }, body: BODY }),
      rawCall(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${e.id}`, { as: st1, params: { courseId: cid(), entryId: e.id }, body: BODY, headers: { "if-match": '"1"' } }),
      rawCall(submitPost, "POST", `/api/courses/${cid()}/entries/${e.id}/submit`, { as: st1, params: { courseId: cid(), entryId: e.id }, empty: true }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("student_id_required");
    }
    expect(await row(e.id)).toMatchObject({ version: 1, status: "draft" });
    expect(await db.sheetEntry.count({ where: { templateId: t.id, studentId: world.studentA2.id } })).toBe(0);
  });

  it("본인 id면(대소문자 무관) 통과한다. 로그인하지 않은 요청은 헤더와 상관없이 가드가 401로 막는다", async () => {
    const t = await seedTemplate(cid());
    const ok = await rawCall(firstSavePost, "POST", `/api/courses/${cid()}/templates/${t.id}/entry`, { as: st2, params: { courseId: cid(), templateId: t.id }, body: BODY, headers: { "x-student-id": world.studentA2.id.toUpperCase() } });
    expect(ok.status).toBe(201);
    const anon = await rawCall(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { params: { courseId: cid() }, headers: { "x-student-id": world.studentA1.id } });
    expect(anon.status).toBe(401);
  });
});
