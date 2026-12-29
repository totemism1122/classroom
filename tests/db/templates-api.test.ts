import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as templateGet, PATCH as templatePatch, DELETE as templateDelete } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/route";
import { POST as duplicatePost } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/duplicate/route";
import { GET as templatesGet, POST as templatesPost } from "@/app/api/admin/courses/[courseId]/templates/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { GET as studentTemplatesGet } from "@/app/api/courses/[courseId]/templates/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import type { StudentTemplate, TemplateDetail, TemplateSummary } from "@/modules/sheets/templates";
import type { SchemaIssue, TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 템플릿 CRUD API(이슈 106, ADR 0022 1·5절). 라우트 핸들러를 실제 DB로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));

let world: World;
let courseRO: { id: string }; // 교사 A의 읽기 전용 학년도 강좌
let sA: string;
let sB: string;
let stA: string;
let stB: string;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  await db.sheetEntry.deleteMany();
  await db.sheetTemplate.deleteMany();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

const SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 3,
  columns: [
    { key: "memo", label: "메모", type: "text" },
    { key: "score", label: "점수", type: "number", teacherOnly: true },
  ],
};
const OBSERVATION: TemplateSchema = { ...SCHEMA, columns: [{ key: "note", label: "관찰", type: "long_text", teacherOnly: true }] };
const withColumns = (columns: TemplateSchema["columns"], over: Partial<TemplateSchema> = {}): TemplateSchema => ({ ...SCHEMA, ...over, columns });

const base = (courseId: string) => `/api/admin/courses/${courseId}/templates`;
const listReq = (as: string | undefined, courseId: string, query = "") => call(templatesGet, "GET", base(courseId), { as, params: { courseId }, query });
const createReq = (as: string | undefined, courseId: string, body: unknown, extra: { origin?: string } = {}) => call(templatesPost, "POST", base(courseId), { as, params: { courseId }, body, ...extra });
const detailReq = (as: string | undefined, courseId: string, templateId: string) => call(templateGet, "GET", `${base(courseId)}/${templateId}`, { as, params: { courseId, templateId } });
const patchReq = (as: string | undefined, courseId: string, templateId: string, body: unknown) =>
  call(templatePatch, "PATCH", `${base(courseId)}/${templateId}`, { as, params: { courseId, templateId }, body });
const deleteReq = (as: string | undefined, courseId: string, templateId: string, extra: { origin?: string } = {}) =>
  call(templateDelete, "DELETE", `${base(courseId)}/${templateId}`, { as, params: { courseId, templateId }, ...extra });
const duplicateReq = (as: string | undefined, courseId: string, templateId: string) =>
  call(duplicatePost, "POST", `${base(courseId)}/${templateId}/duplicate`, { as, params: { courseId, templateId }, empty: true });
const studentList = (as: string | undefined, courseId: string) => call(studentTemplatesGet, "GET", `/api/courses/${courseId}/templates`, { as, params: { courseId } });

const template = async (res: Response) => (await json<{ template: TemplateDetail }>(res)).template;
const issuesOf = async (res: Response) => (await json<{ issues: SchemaIssue[] }>(res)).issues;

/** API를 거치지 않고 DB에 바로 템플릿을 만든다. */
const seed = (courseId: string, over: { title?: string; schema?: TemplateSchema; published?: boolean; archivedAt?: Date | null; createdAt?: Date } = {}) => {
  const schema = over.schema ?? SCHEMA;
  return db.sheetTemplate.create({
    data: { courseId, title: over.title ?? "수행평가", mode: schema.mode, schemaJson: schema as never, version: schema.version, published: over.published ?? false, archivedAt: over.archivedAt ?? null, createdAt: over.createdAt },
  });
};
const seedEntry = (templateId: string, studentId = world.studentA1.id) =>
  db.sheetEntry.create({ data: { templateId, studentId, status: "draft", dataJson: { rows: [{ id: "r1", cells: { memo: "안녕" } }] }, lastSavedAt: new Date() } });

describe("권한 표", () => {
  it("다른 교사는 모든 교사 라우트가 403이고 DB가 바뀌지 않는다(소유 교사는 403이 아니다)", async () => {
    const t = await seed(world.courseA.id);
    const courseId = world.courseA.id;
    const params = { courseId, templateId: t.id };
    const seededEntry = await seedEntry(t.id);
    expect(seededEntry.id).toBeTruthy();
    await expectOtherTeacherForbidden(
      [
        { name: "목록", handler: templatesGet, method: "GET", path: base(courseId), params: { courseId } },
        { name: "생성", handler: templatesPost, method: "POST", path: base(courseId), params: { courseId }, body: { title: "새 표", schema: SCHEMA } },
        { name: "읽기", handler: templateGet, method: "GET", path: `${base(courseId)}/${t.id}`, params },
        { name: "수정", handler: templatePatch, method: "PATCH", path: `${base(courseId)}/${t.id}`, params, body: { title: "바꿈" } },
        { name: "복제", handler: duplicatePost, method: "POST", path: `${base(courseId)}/${t.id}/duplicate`, params, empty: true },
        { name: "삭제", handler: templateDelete, method: "DELETE", path: `${base(courseId)}/${t.id}`, params },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
  });

  it("학생은 교사 라우트가 403, 무세션은 401", async () => {
    const t = await seed(world.courseA.id);
    const before = await dbSnapshot();
    const cases: [string, () => Promise<Response>][] = [
      ["목록", () => listReq(stA, world.courseA.id)],
      ["생성", () => createReq(stA, world.courseA.id, { title: "x", schema: SCHEMA })],
      ["읽기", () => detailReq(stA, world.courseA.id, t.id)],
      ["수정", () => patchReq(stA, world.courseA.id, t.id, { published: true })],
      ["복제", () => duplicateReq(stA, world.courseA.id, t.id)],
      ["삭제", () => deleteReq(stA, world.courseA.id, t.id)],
    ];
    for (const [name, run] of cases) expect((await run()).status, `학생 ${name}`).toBe(403);
    const anonymous: [string, () => Promise<Response>][] = [
      ["목록", () => listReq(undefined, world.courseA.id)],
      ["생성", () => createReq(undefined, world.courseA.id, { title: "x", schema: SCHEMA })],
      ["읽기", () => detailReq(undefined, world.courseA.id, t.id)],
      ["수정", () => patchReq(undefined, world.courseA.id, t.id, { published: true })],
      ["복제", () => duplicateReq(undefined, world.courseA.id, t.id)],
      ["삭제", () => deleteReq(undefined, world.courseA.id, t.id)],
    ];
    for (const [name, run] of anonymous) expect((await run()).status, `무세션 ${name}`).toBe(401);
    expect(await dbSnapshot()).toBe(before);
  });

  it("학생용 목록: 교사 세션은 403, 무세션 401, 다른 강좌 학생 403", async () => {
    expect((await studentList(sA, world.courseA.id)).status).toBe(403);
    expect((await studentList(undefined, world.courseA.id)).status).toBe(401);
    expect((await studentList(stB, world.courseA.id)).status).toBe(403);
  });

  it("내 다른 강좌의 템플릿 id를 이 강좌 경로에 넣으면 404(읽기·수정·복제·삭제 모두, DB 변화 없음)", async () => {
    const other = await makeCourse({ teacher: world.teacherA, year: world.year, classNo: 9 });
    const t = await seed(other.id);
    const before = await dbSnapshot();
    expect((await detailReq(sA, world.courseA.id, t.id)).status).toBe(404);
    expect((await patchReq(sA, world.courseA.id, t.id, { published: true })).status).toBe(404);
    expect((await duplicateReq(sA, world.courseA.id, t.id)).status).toBe(404);
    expect((await deleteReq(sA, world.courseA.id, t.id)).status).toBe(404);
    expect((await detailReq(sA, world.courseA.id, "not-a-uuid")).status).toBe(404);
    expect(await dbSnapshot()).toBe(before);
  });
});

describe("생성·읽기·목록", () => {
  it("생성: 201, 비공개, version 1 강제(보낸 version은 무시)", async () => {
    const res = await createReq(sA, world.courseA.id, { title: "  1학기 수행평가  ", schema: { ...SCHEMA, version: 7 } });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const created = await template(res);
    expect(created).toMatchObject({ title: "1학기 수행평가", mode: "assessment", version: 1, published: false, archivedAt: null, copiedFromId: null, observation: false, entryCount: 0, columnCount: 2 });
    expect(created.schema.version).toBe(1);
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.courseId).toBe(world.courseA.id);
    expect(row.version).toBe(1);
    expect(await db.auditLog.count({ where: { action: "template.create", target: created.id, actorId: world.teacherA.id } })).toBe(1);
  });

  it("생성: 문서 오류는 400 invalid_schema와 issues(열 path 포함)이고 아무것도 만들지 않는다", async () => {
    const res = await createReq(sA, world.courseA.id, { title: "x", schema: withColumns([{ key: "a", label: "", type: "select" } as never]) });
    expect(res.status).toBe(400);
    const body = await json<{ error: { code: string; message: string }; issues: SchemaIssue[] }>(res);
    expect(body.error.code).toBe("invalid_schema");
    expect(body.issues.map((i) => i.path)).toEqual(expect.arrayContaining(["columns[0].label", "columns[0].options"]));
    expect(await db.sheetTemplate.count()).toBe(0);
    expect((await createReq(sA, world.courseA.id, { title: "x", schema: "문자열" })).status).toBe(400);
    expect((await createReq(sA, world.courseA.id, { title: "x" })).status).toBe(400);
  });

  it("생성: 제목·알 수 없는 키·교차 출처 거부", async () => {
    expect((await createReq(sA, world.courseA.id, { title: "  ", schema: SCHEMA })).status).toBe(400);
    expect((await createReq(sA, world.courseA.id, { title: "x", schema: SCHEMA, published: true })).status).toBe(400);
    expect((await createReq(sA, world.courseA.id, { title: "x", schema: SCHEMA }, { origin: "https://evil.test" })).status).toBe(403);
    expect(await db.sheetTemplate.count()).toBe(0);
  });

  it("관찰기록 표(교사 전용 열만, 결정 H)를 만들 수 있고 observation으로 표시된다. 가변 행·포트폴리오는 400", async () => {
    const created = await template(await createReq(sA, world.courseA.id, { title: "관찰", schema: OBSERVATION }));
    expect(created.observation).toBe(true);
    const grow = await createReq(sA, world.courseA.id, { title: "관찰2", schema: { ...OBSERVATION, rowMode: "growable", rowCount: undefined } });
    expect(grow.status).toBe(400);
    expect((await issuesOf(grow)).map((i) => i.code)).toContain("observation_sheet_constraints");
  });

  it("읽기: 문서와 엔트리 수를 준다", async () => {
    const t = await seed(world.courseA.id);
    await seedEntry(t.id);
    await seedEntry(t.id, (await makeStudent({ course: world.courseA, number: 9 })).id);
    const got = await template(await detailReq(sA, world.courseA.id, t.id));
    expect(got).toMatchObject({ id: t.id, entryCount: 2, version: 1 });
    expect(got.schema.columns.map((c) => c.key)).toEqual(["memo", "score"]);
  });

  it("목록: 게시 여부와 상관없이 내 강좌 것만, 최신순. 보관함은 기본 제외·include 포함·only 보관분만", async () => {
    const t = (n: number) => new Date(`2026-10-0${n}T00:00:00Z`);
    const oldOne = await seed(world.courseA.id, { title: "오래된", published: true, createdAt: t(1) });
    const draft = await seed(world.courseA.id, { title: "초안", createdAt: t(3) });
    const archived = await seed(world.courseA.id, { title: "보관", published: true, archivedAt: new Date(), createdAt: t(2) });
    await seed(world.courseB.id, { title: "다른 교사" });
    const ids = async (query = "") => (await json<{ templates: TemplateSummary[] }>(await listReq(sA, world.courseA.id, query))).templates.map((x) => x.id);
    expect(await ids()).toEqual([draft.id, oldOne.id]);
    expect(await ids("?archived=exclude")).toEqual([draft.id, oldOne.id]);
    expect(await ids("?archived=include")).toEqual([draft.id, archived.id, oldOne.id]);
    expect(await ids("?archived=only")).toEqual([archived.id]);
    expect((await listReq(sA, world.courseA.id, "?archived=nope")).status).toBe(400);
    const one = (await json<{ templates: TemplateSummary[] }>(await listReq(sA, world.courseA.id, "?archived=only"))).templates[0];
    expect(one).not.toHaveProperty("schema");
  });
});

describe("수정과 버전", () => {
  it("문서를 바꾸면 version이 1 오르고 mode 열과 문서가 같이 바뀐다. 같은 문서는 올리지 않는다", async () => {
    const t = await template(await createReq(sA, world.courseA.id, { title: "표", schema: SCHEMA }));
    const same = await template(await patchReq(sA, world.courseA.id, t.id, { schema: t.schema }));
    expect(same.version).toBe(1);
    expect(await db.auditLog.count({ where: { action: "template.update", target: t.id } })).toBe(0);

    const next = await template(await patchReq(sA, world.courseA.id, t.id, { schema: withColumns([...SCHEMA.columns, { key: "extra", label: "추가", type: "checkbox" }]) }));
    expect(next.version).toBe(2);
    expect(next.schema.version).toBe(2);
    expect(next.schema.columns.map((c) => c.key)).toEqual(["memo", "score", "extra"]);
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.version).toBe(2);
    expect((row.schemaJson as unknown as TemplateSchema).version).toBe(2);
    const third = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...next.schema, rowCount: 4 } }));
    expect(third.version).toBe(3);
    const audit = await db.auditLog.findMany({ where: { action: "template.update", target: t.id }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => a.meta)).toEqual([{ fields: ["schema"], version: 2 }, { fields: ["schema"], version: 3 }]);
  });

  it("보낸 schema.version이 저장본과 다르면 409 template_stale(최신 템플릿 동봉)이고 아무것도 쓰지 않는다", async () => {
    const t = await template(await createReq(sA, world.courseA.id, { title: "표", schema: SCHEMA }));
    const second = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...t.schema, rowCount: 4 } })); // 다른 탭의 저장
    const before = await dbSnapshot();
    for (const version of [1, 3, 99]) {
      const res = await patchReq(sA, world.courseA.id, t.id, { title: "덮어쓰기", schema: { ...t.schema, version, rowCount: 9 } });
      expect(res.status, `version ${version}`).toBe(409);
      const body = await json<{ error: { code: string }; current: TemplateDetail }>(res);
      expect(body.error.code).toBe("template_stale");
      expect(body.current).toMatchObject({ id: t.id, version: 2, title: "표" });
    }
    expect(await dbSnapshot()).toBe(before);
    expect(second.version).toBe(2);
    // version이 없거나 정수가 아니면 stale이 아니라 문서 오류(400)
    const noVersion: Partial<TemplateSchema> = { ...second.schema };
    delete noVersion.version;
    expect((await patchReq(sA, world.courseA.id, t.id, { schema: noVersion })).status).toBe(400);
    // 제목·게시·보관만 보내는 PATCH는 버전과 무관하다
    expect((await patchReq(sA, world.courseA.id, t.id, { title: "새 제목" })).status).toBe(200);
  });

  it("오래된 탭이 같은 key로 새 열을 만들어도 숨겨진 열을 '복원'하지 않는다(stale로 막힌다)", async () => {
    const t = await seed(world.courseA.id);
    await seedEntry(t.id);
    const staleTab = (await template(await detailReq(sA, world.courseA.id, t.id))).schema; // 버전 1
    const other = await template(await patchReq(sA, world.courseA.id, t.id, { schema: withColumns([SCHEMA.columns[0], { key: "extra", label: "옛 질문", type: "text" }]) }));
    await patchReq(sA, world.courseA.id, t.id, { schema: { ...other.schema, columns: [SCHEMA.columns[0]] } }); // extra가 숨겨진다
    const res = await patchReq(sA, world.courseA.id, t.id, { schema: { ...staleTab, columns: [...staleTab.columns, { key: "extra", label: "새 질문", type: "text" }] } });
    expect(res.status).toBe(409);
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } });
    expect((row.schemaJson as unknown as TemplateSchema).columns.find((c) => c.key === "extra")).toMatchObject({ hidden: true, label: "옛 질문" });
  });

  it("숨긴 열의 위치만 다른 같은 내용은 version을 올리지 않는다", async () => {
    const schema = withColumns([{ key: "old", label: "옛 열", type: "text", hidden: true }, ...SCHEMA.columns]);
    const t = await seed(world.courseA.id, { schema });
    await seedEntry(t.id);
    const res = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...schema, columns: SCHEMA.columns } }));
    expect(res.version).toBe(1);
  });

  it("엔트리가 없으면 mode·행 수 감소·가변→고정·열 삭제가 모두 되고 열은 지워진다", async () => {
    const t = await template(await createReq(sA, world.courseA.id, { title: "표", schema: SCHEMA }));
    const grown = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...SCHEMA, mode: "portfolio", rowMode: "growable", rowCount: undefined, columns: [SCHEMA.columns[0]] } }));
    expect(grown).toMatchObject({ mode: "portfolio", version: 2 });
    expect((await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).mode).toBe("portfolio");
    const back = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...SCHEMA, version: 2, rowCount: 1, columns: [SCHEMA.columns[0]] } }));
    expect(back.schema.columns.map((c) => c.key)).toEqual(["memo"]);
    expect(back.schema.columns.some((c) => c.hidden)).toBe(false);
  });

  it("엔트리가 있으면: 열 삭제는 hidden, 행 수 증가·고정→가변은 허용, 같은 key를 다시 보내면 복원", async () => {
    const t = await seed(world.courseA.id);
    await seedEntry(t.id);
    const removed = await template(await patchReq(sA, world.courseA.id, t.id, { schema: withColumns([SCHEMA.columns[0]], { rowCount: 5 }) }));
    expect(removed.version).toBe(2);
    expect(removed.schema.rowCount).toBe(5);
    expect(removed.schema.columns.find((c) => c.key === "score")).toMatchObject({ hidden: true });
    const restored = await template(await patchReq(sA, world.courseA.id, t.id, { schema: withColumns(SCHEMA.columns, { rowCount: 5, version: 2 }) }));
    expect(restored.schema.columns.find((c) => c.key === "score")?.hidden).toBeUndefined();
    const growable = await template(await patchReq(sA, world.courseA.id, t.id, { schema: { ...restored.schema, rowMode: "growable", rowCount: undefined } }));
    expect(growable.schema.rowMode).toBe("growable");
  });

  it("엔트리가 있으면 결정 E·F·H 변경은 400(issues)이고 DB가 바뀌지 않는다", async () => {
    const t = await seed(world.courseA.id);
    await seedEntry(t.id);
    const before = await dbSnapshot();
    const rejected = async (schema: TemplateSchema, code: string) => {
      const res = await patchReq(sA, world.courseA.id, t.id, { schema });
      expect(res.status, code).toBe(400);
      const body = await json<{ error: { code: string }; issues: SchemaIssue[] }>(res);
      expect(body.error.code).toBe("invalid_schema");
      expect(body.issues.map((i) => i.code), code).toContain(code);
    };
    await rejected({ ...SCHEMA, rowCount: 2 }, "row_count_decrease"); // E
    await rejected(withColumns([SCHEMA.columns[0]], { mode: "portfolio", rowMode: "growable", rowCount: undefined }), "mode_change"); // F
    await rejected(withColumns([{ key: "memo", label: "메모", type: "long_text" }, SCHEMA.columns[1]]), "type_change");
    await rejected(withColumns([SCHEMA.columns[0], { key: "score", label: "점수", type: "number" }]), "teacher_only_change");
    await rejected(withColumns([{ ...SCHEMA.columns[0], hidden: true }, ...OBSERVATION.columns]), "observation_change"); // H
    expect(await dbSnapshot()).toBe(before);
  });

  it("가변→고정 전환은 엔트리가 있을 때만 거부한다", async () => {
    const grow: TemplateSchema = { ...SCHEMA, rowMode: "growable", rowCount: undefined } as TemplateSchema;
    const a = await seed(world.courseA.id, { schema: grow });
    const b = await seed(world.courseA.id, { schema: grow });
    await seedEntry(b.id);
    expect((await patchReq(sA, world.courseA.id, a.id, { schema: { ...SCHEMA } })).status).toBe(200);
    const res = await patchReq(sA, world.courseA.id, b.id, { schema: { ...SCHEMA } });
    expect(res.status).toBe(400);
    expect((await issuesOf(res)).map((i) => i.code)).toContain("row_mode_change");
  });

  it("판단과 갱신이 한 트랜잭션이다: 템플릿 행을 잠근 학생의 첫 저장이 끝나기를 기다렸다가 엔트리를 보고 E를 적용한다", async () => {
    const t = await seed(world.courseA.id);
    let patching!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      patching = patchReq(sA, world.courseA.id, t.id, { schema: { ...SCHEMA, rowCount: 2 } }); // 잠금 때문에 기다린다
      // PATCH의 트랜잭션이 템플릿 행 잠금을 기다리는 중임을 확인한 뒤에 엔트리를 만든다(시간 대기가 아니라 대기 상태를 본다).
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_templates%FOR UPDATE%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("PATCH가 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA1.id, status: "draft", lastSavedAt: new Date() } });
    });
    const res = await patching;
    expect(res.status).toBe(400);
    expect((await issuesOf(res)).map((i) => i.code)).toContain("row_count_decrease");
    expect(((await db.sheetTemplate.findUniqueOrThrow({ where: { id: t.id } })).schemaJson as unknown as TemplateSchema).rowCount).toBe(3);
  });

  it("제목·게시·보관·복원: version은 그대로이고 audit에 필드가 남는다", async () => {
    const t = await seed(world.courseA.id, { title: "표" });
    const renamed = await template(await patchReq(sA, world.courseA.id, t.id, { title: " 새 이름 ", published: true }));
    expect(renamed).toMatchObject({ title: "새 이름", published: true, version: 1 });
    const archived = await template(await patchReq(sA, world.courseA.id, t.id, { archived: true }));
    expect(archived.archivedAt).not.toBeNull();
    const again = await template(await patchReq(sA, world.courseA.id, t.id, { archived: true }));
    expect(again.archivedAt).toBe(archived.archivedAt); // 이미 보관 중이면 시각을 바꾸지 않는다
    const restored = await template(await patchReq(sA, world.courseA.id, t.id, { archived: false, published: false }));
    expect(restored).toMatchObject({ archivedAt: null, published: false, version: 1 });
    const audit = await db.auditLog.findMany({ where: { action: "template.update", target: t.id }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => (a.meta as { fields: string[] }).fields)).toEqual([["title", "published"], ["archived"], ["published", "archived"]]);
  });

  it("본문 검사: 빈 본문·알 수 없는 키·잘못된 형식은 400", async () => {
    const t = await seed(world.courseA.id);
    for (const body of [{}, { nope: 1 }, { published: "yes" }, { title: "" }, { schema: 5 }]) {
      expect((await patchReq(sA, world.courseA.id, t.id, body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("삭제와 보관", () => {
  it("엔트리가 없으면 지워지고 audit이 남는다", async () => {
    const t = await seed(world.courseA.id, { published: true });
    const res = await deleteReq(sA, world.courseA.id, t.id);
    expect(res.status).toBe(200);
    expect(await db.sheetTemplate.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: "template.delete", target: t.id } })).toBe(1);
  });

  it("엔트리가 하나라도 있으면 409 has_entries이고 템플릿·엔트리가 그대로다", async () => {
    const t = await seed(world.courseA.id);
    await seedEntry(t.id);
    const before = await dbSnapshot();
    const res = await deleteReq(sA, world.courseA.id, t.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("has_entries");
    expect(await dbSnapshot()).toBe(before);
  });

  it("교차 출처 삭제는 403", async () => {
    const t = await seed(world.courseA.id);
    expect((await deleteReq(sA, world.courseA.id, t.id, { origin: "https://evil.test" })).status).toBe(403);
    expect(await db.sheetTemplate.count()).toBe(1);
  });

  it("보관·게시 취소하면 학생 목록에서 빠지고 교사 목록·읽기·엔트리는 그대로, 복원하면 돌아온다(결정 K)", async () => {
    const t = await seed(world.courseA.id, { title: "공개 표", published: true });
    await seedEntry(t.id);
    const ids = async () => (await json<{ templates: StudentTemplate[] }>(await studentList(stA, world.courseA.id))).templates.map((x) => x.id);
    expect(await ids()).toEqual([t.id]);

    await patchReq(sA, world.courseA.id, t.id, { archived: true });
    expect(await ids()).toEqual([]);
    const teacherIds = async (query: string) => (await json<{ templates: TemplateSummary[] }>(await listReq(sA, world.courseA.id, query))).templates.map((x) => x.id);
    expect(await teacherIds("?archived=include")).toEqual([t.id]);
    expect((await detailReq(sA, world.courseA.id, t.id)).status).toBe(200);
    expect(await db.sheetEntry.count({ where: { templateId: t.id } })).toBe(1);

    await patchReq(sA, world.courseA.id, t.id, { archived: false });
    expect(await ids()).toEqual([t.id]);
    await patchReq(sA, world.courseA.id, t.id, { published: false });
    expect(await ids()).toEqual([]);
    expect(await teacherIds("")).toEqual([t.id]);
    expect(await db.sheetEntry.count({ where: { templateId: t.id } })).toBe(1);
  });
});

describe("학생용 목록", () => {
  it("게시·미보관·관찰기록 표 아님만, 내 강좌 것만, 오래된 순", async () => {
    const t = (n: number) => new Date(`2026-10-0${n}T00:00:00Z`);
    const shown = await seed(world.courseA.id, { title: "보이는 표", published: true, createdAt: t(2) });
    const portfolio = await seed(world.courseA.id, {
      title: "포트폴리오",
      published: true,
      createdAt: t(1),
      schema: { ...SCHEMA, mode: "portfolio", rowMode: "growable", rowCount: undefined, columns: [SCHEMA.columns[0]] } as TemplateSchema,
    });
    await seed(world.courseA.id, { title: "미게시", published: false });
    await seed(world.courseA.id, { title: "보관", published: true, archivedAt: new Date() });
    await seed(world.courseA.id, { title: "관찰기록", published: true, schema: OBSERVATION });
    await seed(world.courseB.id, { title: "다른 강좌", published: true });
    const res = await studentList(stA, world.courseA.id);
    expect(res.status).toBe(200);
    const { templates } = await json<{ templates: StudentTemplate[] }>(res);
    expect(templates.map((x) => x.id)).toEqual([portfolio.id, shown.id]);
  });

  it("열 정의는 hidden·teacherOnly 열을 빼고(결정 L) export·출처·게시 상태 같은 교사용 필드는 없다", async () => {
    const schema = withColumns([...SCHEMA.columns, { key: "old", label: "옛 열", type: "text", hidden: true }], { export: { sheetName: "비밀 시트", includeTeacherColumns: true } });
    const t = await seed(world.courseA.id, { published: true, schema });
    const { templates } = await json<{ templates: StudentTemplate[] }>(await studentList(stA, world.courseA.id));
    expect(templates).toEqual([{ id: t.id, title: "수행평가", mode: "assessment", version: 1, rowMode: "fixed", rowCount: 3, columns: [SCHEMA.columns[0]] }]);
    expect(JSON.stringify(templates)).not.toContain("비밀 시트");
    expect(JSON.stringify(templates)).not.toContain("score");
  });
});

describe("복제", () => {
  it("같은 강좌에 비공개·version 1·copied_from_id로 만들고 hidden 열은 뺀다. 엔트리는 복사하지 않는다", async () => {
    const schema = withColumns([...SCHEMA.columns, { key: "old", label: "옛 열", type: "text", hidden: true }], { version: 4 });
    const src = await seed(world.courseA.id, { title: "원본", published: true, schema });
    await seedEntry(src.id);
    const res = await duplicateReq(sA, world.courseA.id, src.id);
    expect(res.status).toBe(201);
    const copy = await template(res);
    expect(copy).toMatchObject({ title: "원본 (복사)", published: false, archivedAt: null, version: 1, copiedFromId: src.id, entryCount: 0, mode: "assessment" });
    expect(copy.schema.version).toBe(1);
    expect(copy.schema.columns.map((c) => c.key)).toEqual(["memo", "score"]);
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: copy.id } });
    expect(row.courseId).toBe(world.courseA.id);
    expect(await db.sheetEntry.count({ where: { templateId: copy.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "template.duplicate", target: copy.id } })).toBe(1);
  });

  it("긴 제목은 100자 안으로 줄여 (복사)를 붙인다", async () => {
    const src = await seed(world.courseA.id, { title: "가".repeat(100) });
    const copy = await template(await duplicateReq(sA, world.courseA.id, src.id));
    expect([...copy.title]).toHaveLength(100);
    expect(copy.title.endsWith(" (복사)")).toBe(true);
  });
});

describe("제출 확인 문구(ADR 0036)", () => {
  const WITH = { ...SCHEMA, submitMessage: "이름을 확인하세요." };

  it("학생이 쓰던 표에서 문구만 고치면 version만 오르고, 학생은 쓰던 버전 그대로 이어 저장한다", async () => {
    const t = await seed(world.courseA.id, { published: true });
    const entry = await seedEntry(t.id);
    const updated = await template(await patchReq(sA, world.courseA.id, t.id, { schema: WITH }));
    expect([updated.version, updated.schema.submitMessage, updated.schema.columns]).toEqual([2, "이름을 확인하세요.", SCHEMA.columns]);
    expect(await db.sheetEntry.findUniqueOrThrow({ where: { id: entry.id } })).toEqual(entry);

    const saved = await call(entryPatch, "PATCH", `/api/courses/${world.courseA.id}/entries/${entry.id}`, {
      as: stA,
      params: { courseId: world.courseA.id, entryId: entry.id },
      headers: { "if-match": `"${entry.version}"`, "x-student-id": world.studentA1.id },
      body: { cells: [{ rowId: "r2", key: "memo", value: "이어 씀" }] },
    });
    expect(saved.status).toBe(200);
  });

  it("학생에게 문구가 가고, 없는 템플릿은 항목이 없다. 복제해도 따라간다", async () => {
    await seed(world.courseA.id, { title: "옛", published: true, createdAt: new Date("2020-01-01") });
    const t = await seed(world.courseA.id, { published: true, schema: WITH as TemplateSchema });
    const { templates } = await json<{ templates: StudentTemplate[] }>(await studentList(stA, world.courseA.id));
    expect(templates.map((x) => x.submitMessage)).toEqual([undefined, "이름을 확인하세요."]);
    expect("submitMessage" in templates[0]).toBe(false);
    expect((await template(await duplicateReq(sA, world.courseA.id, t.id))).schema.submitMessage).toBe("이름을 확인하세요.");
  });
});

describe("읽기 전용 학년도", () => {
  it("생성·수정·삭제·복제는 409 read_only이고 읽기는 된다", async () => {
    const t = await seed(courseRO.id);
    const before = await dbSnapshot();
    for (const [name, res] of [
      ["생성", await createReq(sA, courseRO.id, { title: "x", schema: SCHEMA })],
      ["수정", await patchReq(sA, courseRO.id, t.id, { published: true })],
      ["보관", await patchReq(sA, courseRO.id, t.id, { archived: true })],
      ["삭제", await deleteReq(sA, courseRO.id, t.id)],
      ["복제", await duplicateReq(sA, courseRO.id, t.id)],
    ] as const) {
      expect(res.status, name).toBe(409);
      expect(await errorCode(res), name).toBe("read_only");
    }
    expect(await dbSnapshot()).toBe(before);
    expect((await listReq(sA, courseRO.id)).status).toBe(200);
    expect((await detailReq(sA, courseRO.id, t.id)).status).toBe(200);
  });
});
