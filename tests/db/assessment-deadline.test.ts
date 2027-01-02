import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as teacherAccessGet } from "@/app/api/admin/courses/[courseId]/access/route";
import { POST as libraryCopyPost } from "@/app/api/admin/courses/[courseId]/library-copy/route";
import { POST as reopenPost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/reopen/route";
import { POST as duplicatePost } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/duplicate/route";
import { GET as entriesGet } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/entries/route";
import { DELETE as extensionDelete, PUT as extensionPut } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/extensions/[studentId]/route";
import { PATCH as templatePatch } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/route";
import { GET as accessGet } from "@/app/api/courses/[courseId]/access/route";
import { DELETE as attachmentDelete } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
import { POST as attachmentPost } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as submitPost } from "@/app/api/courses/[courseId]/entries/[entryId]/submit/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { POST as firstAttachmentPost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/attachments/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { db } from "@/lib/db";
import { seoulParts, toDateColumn } from "@/lib/time";
import { createSession } from "@/modules/auth/session";
import { newEntryStorageKey } from "@/modules/files/storage";
import { getTeacherEntry } from "@/modules/sheets/teacher-entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { authHeaders, errorCode, json, routeCaller, SITE } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 수행평가 과제별 마감(이슈 166, ADR 0027): 서버가 판정한다. 시계는 now()를 대체해 마감 정각 앞뒤를 만든다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const clock = vi.hoisted(() => ({ at: null as Date | null }));
vi.mock("@/lib/time", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/time")>();
  return { ...actual, now: () => clock.at ?? actual.now() };
});

const rawCall = routeCaller((token) => (cookie.token = token));
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

/** 한국 2027-04-12(월) 10:00 */
const DUE = new Date("2027-04-12T01:00:00.000Z");
const DUE_KST = "2027-04-12T10:00:00+09:00";
const LATER_KST = "2027-04-12T11:00:00+09:00";
const LATER = new Date("2027-04-12T02:00:00.000Z");
const BEFORE = new Date(DUE.getTime() - 1000);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "메모", type: "text" },
    { key: "photo", label: "사진", type: "image" },
    { key: "score", label: "점수", type: "number", teacherOnly: true },
  ],
};

let world: World;
let sA: string;
let sB: string;
let st1: string;
let st2: string;

beforeAll(async () => {
  vi.stubEnv("FILES_DIR", mkdtempSync(join(tmpdir(), "classroom-deadline-")));
  vi.stubEnv("SESSION_SECRET", "test-session-secret-0123456789abcdef");
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  clock.at = BEFORE;
  await resetRuntime();
  await db.student.updateMany({ data: { status: "active" } });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  st2 = (await createSession({ studentId: world.studentA2.id })).token;
  studentOf.clear();
  studentOf.set(st1, world.studentA1.id);
  studentOf.set(st2, world.studentA2.id);
});

const cid = () => world.courseA.id;
const template = (over: { dueAt?: Date | null; published?: boolean; archivedAt?: Date | null; schema?: TemplateSchema; courseId?: string } = {}) => {
  const schema = over.schema ?? SCHEMA;
  return db.sheetTemplate.create({
    data: { courseId: over.courseId ?? cid(), title: "표", mode: schema.mode, schemaJson: schema as never, published: over.published ?? true, archivedAt: over.archivedAt ?? null, dueAt: over.dueAt === undefined ? DUE : over.dueAt },
  });
};
const entryOf = (templateId: string, studentId = world.studentA1.id, over: { status?: "draft" | "submitted" } = {}) =>
  db.sheetEntry.create({
    data: {
      templateId,
      studentId,
      status: over.status ?? "draft",
      dataJson: { rows: [{ id: "r1", cells: { memo: "처음" } }] },
      lastSavedAt: BEFORE,
      submittedAt: over.status === "submitted" ? BEFORE : null,
    },
  });
const extend = (templateId: string, studentId: string, untilAt = LATER) => db.sheetDueExtension.create({ data: { templateId, studentId, untilAt } });
const stored = async (entryId: string) => (await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } })).dataJson;

const ep = (entryId: string) => ({ courseId: cid(), entryId });
const save = (as: string, entryId: string, value = "바꿈", version = 1) =>
  call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${entryId}`, { as, params: ep(entryId), body: { cells: [{ rowId: "r1", key: "memo", value }] }, headers: { "if-match": `"${version}"` } });
const submit = (as: string, entryId: string) => call(submitPost, "POST", `/api/courses/${cid()}/entries/${entryId}/submit`, { as, params: ep(entryId), empty: true });
const first = (as: string, templateId: string, body: unknown = { cells: [{ rowId: "r1", key: "memo", value: "첫" }] }) =>
  call(firstSavePost, "POST", `/api/courses/${cid()}/templates/${templateId}/entry`, { as, params: { courseId: cid(), templateId }, body });
const upload = (as: string, entryId: string) =>
  call(attachmentPost, "POST", `/api/courses/${cid()}/entries/${entryId}/attachments`, { as, params: ep(entryId), raw: new Uint8Array(PNG), type: "application/octet-stream", query: "?column=photo&row=r1&name=a.png" });
const firstUpload = (as: string, templateId: string) =>
  call(firstAttachmentPost, "POST", `/api/courses/${cid()}/templates/${templateId}/entry/attachments`, { as, params: { courseId: cid(), templateId }, raw: new Uint8Array(PNG), type: "application/octet-stream", query: "?column=photo&row=r1&name=a.png" });
const removePhoto = (as: string, entryId: string, attachmentId: string) =>
  call(attachmentDelete, "DELETE", `/api/courses/${cid()}/entries/${entryId}/attachments/${attachmentId}`, { as, params: { ...ep(entryId), attachmentId } });
const attachmentRow = (entryId: string) =>
  db.entryAttachment.create({ data: { entryId, studentId: world.studentA1.id, columnKey: "photo", rowId: "r1", storageKey: newEntryStorageKey(), originalName: "a.png", mime: "image/png", size: 10, sha256: "0".repeat(64) } });

const putExtension = (as: string, templateId: string, studentId: string, until: unknown = LATER_KST, courseId = cid()) =>
  call(extensionPut, "PUT", `/api/admin/courses/${courseId}/templates/${templateId}/extensions/${studentId}`, { as, params: { courseId, templateId, studentId }, body: { until } });
const dropExtension = (as: string, templateId: string, studentId: string) =>
  call(extensionDelete, "DELETE", `/api/admin/courses/${cid()}/templates/${templateId}/extensions/${studentId}`, { as, params: { courseId: cid(), templateId, studentId } });
const setTemplate = (templateId: string, body: unknown, as = sA) =>
  call(templatePatch, "PATCH", `/api/admin/courses/${cid()}/templates/${templateId}`, { as, params: { courseId: cid(), templateId }, body });
const reopen = (entryId: string, body?: unknown, ifMatch?: string) =>
  call(reopenPost, "POST", `/api/admin/courses/${cid()}/entries/${entryId}/reopen`, { as: sA, params: ep(entryId), ...(body === undefined ? { empty: true } : { body }), headers: ifMatch === undefined ? undefined : { "if-match": ifMatch } });
const access = async (as: string) => json<{ deadlines: Record<string, string> }>(await call(accessGet, "GET", `/api/courses/${cid()}/access`, { as, params: { courseId: cid() } }));
const closeToday = () => db.accessOverride.create({ data: { courseId: cid(), tab: "assessment", onDate: toDateColumn(seoulParts(clock.at!).date), mode: "closed" } });

/** 여섯 쓰기 경로. prepare는 마감 전 상태를 만들고 요청 함수를 돌려준다. */
const WRITES: [string, number, () => Promise<() => Promise<Response>>][] = [
  ["첫 저장", 201, async () => { const t = await template(); return () => first(st1, t.id); }],
  ["자동 저장", 200, async () => { const e = await entryOf((await template()).id); return () => save(st1, e.id); }],
  ["제출", 200, async () => { const e = await entryOf((await template()).id); return () => submit(st1, e.id); }],
  ["사진 올리기", 201, async () => { const e = await entryOf((await template()).id); return () => upload(st1, e.id); }],
  ["첫 사진", 201, async () => { const t = await template(); return () => firstUpload(st1, t.id); }],
  ["사진 지우기", 200, async () => { const e = await entryOf((await template()).id); const a = await attachmentRow(e.id); return () => removePhoto(st1, e.id, a.id); }],
];

describe("마감 판정 (여섯 쓰기 경로)", () => {
  it.each(WRITES)("%s: 마감 직전에는 된다", async (_name, status, prepare) => {
    const send = await prepare();
    expect((await send()).status).toBe(status);
  });

  it.each(WRITES)("%s: 마감 정각부터 423 deadline_passed", async (_name, _status, prepare) => {
    const send = await prepare();
    const before = [await db.sheetEntry.findMany(), await db.entryAttachment.findMany()];
    clock.at = DUE;
    const res = await send();
    expect(res.status).toBe(423);
    expect(await json(res)).toMatchObject({ error: { code: "deadline_passed" }, dueAt: DUE.toISOString() });
    expect([await db.sheetEntry.findMany(), await db.entryAttachment.findMany()]).toEqual(before);
  });

  it.each(WRITES)("%s: 연장받은 학생은 마감 뒤에도 되고, 연장 정각에는 안 된다", async (_name, status, prepare) => {
    const send = await prepare();
    const t = await db.sheetTemplate.findFirstOrThrow();
    await extend(t.id, world.studentA1.id);
    clock.at = LATER;
    expect((await send()).status).toBe(423);
    clock.at = new Date(LATER.getTime() - 1000);
    expect((await send()).status).toBe(status);
  });

  it("다른 학생의 연장은 통하지 않는다", async () => {
    const t = await template();
    await extend(t.id, world.studentA2.id);
    const e = await entryOf(t.id);
    clock.at = DUE;
    expect((await save(st1, e.id)).status).toBe(423);
    expect((await first(st2, t.id)).status).toBe(201);
  });

  it("시간표가 열려 있어도 지난 마감은 열리지 않고, 마감 전이어도 탭이 닫혀 있으면 closed다", async () => {
    const e = await entryOf((await template()).id);
    await db.manualOpen.create({ data: { courseId: cid(), tab: "assessment", untilAt: LATER } });
    clock.at = DUE;
    expect(await errorCode(await save(st1, e.id))).toBe("deadline_passed");
    await db.manualOpen.deleteMany();
    clock.at = BEFORE;
    await closeToday();
    expect(await errorCode(await save(st1, e.id))).toBe("closed");
    clock.at = DUE;
    expect(await errorCode(await save(st1, e.id))).toBe("closed"); // 둘 다면 closed가 먼저
  });

  it("마감이 없는 과제와 포트폴리오는 그대로 쓸 수 있다", async () => {
    const e = await entryOf((await template({ dueAt: null })).id);
    clock.at = LATER;
    expect((await save(st1, e.id)).status).toBe(200);
  });

  it("검사 순서: 형식 400·제출 403이 마감보다 먼저, 첫 저장에 엔트리가 있으면 409가 먼저, 마감이 읽기 전용보다 먼저", async () => {
    const t = await template();
    const e = await entryOf(t.id, world.studentA1.id, { status: "submitted" });
    clock.at = DUE;
    expect(await errorCode(await save(st1, e.id))).toBe("entry_locked");
    expect(await errorCode(await submit(st1, e.id))).toBe("entry_locked");
    expect((await first(st1, t.id, { cells: [{ rowId: "r9", key: "memo", value: "x" }] })).status).toBe(400);
    expect(await errorCode(await first(st1, t.id))).toBe("version_conflict");
  });

  it("마감 전에 쓴 초안은 마감 뒤에도 draft이고(자동 제출 없음) 읽을 수 있다", async () => {
    const e = await entryOf((await template()).id);
    clock.at = LATER;
    const res = await call(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } });
    const { entries } = await json<{ entries: { duePassed: boolean; entry: { status: string } }[] }>(res);
    expect(entries).toEqual([expect.objectContaining({ duePassed: true, entry: expect.objectContaining({ status: "draft" }) })]);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("draft");
  });

  it("닫힌 시간에 쓴 것이 마감 뒤 열림 때 올라오면 거부하고 서버 내용은 그대로다", async () => {
    const e = await entryOf((await template()).id);
    await closeToday();
    expect(await errorCode(await save(st1, e.id, "기기 보관"))).toBe("closed");
    clock.at = DUE;
    await db.accessOverride.deleteMany();
    expect(await errorCode(await save(st1, e.id, "기기 보관"))).toBe("deadline_passed");
    expect(await stored(e.id)).toEqual({ rows: [{ id: "r1", cells: { memo: "처음" } }] });
  });

  it("마감 전에 시작해 마감 뒤에 다 받은 사진은 423이고 첨부가 남지 않는다", async () => {
    const e = await entryOf((await template()).id);
    const body = new ReadableStream<Uint8Array>(
      {
        // 서버가 본문을 읽기 시작할 때(본문 전 검사는 지난 뒤) 마감이 된다
        pull(controller) {
          clock.at = DUE;
          controller.enqueue(new Uint8Array(PNG));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const headers = authHeaders({ session: st1, contentType: "application/octet-stream", headers: { "x-student-id": world.studentA1.id } });
    cookie.token = st1;
    const req = new Request(`${SITE}/api/courses/${cid()}/entries/${e.id}/attachments?column=photo&row=r1&name=a.png`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
    const res = await attachmentPost(req, { params: Promise.resolve(ep(e.id)) } as never);
    expect(await errorCode(res)).toBe("deadline_passed");
    expect(await db.entryAttachment.count()).toBe(0);
  });

  it("엔트리 잠금을 기다리는 동안 마감이 된 사진은 423이고 첨부가 남지 않는다", async () => {
    const e = await entryOf((await template()).id);
    let pending!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${e.id}::uuid FOR UPDATE`;
      pending = upload(st1, e.id);
      await expect
        .poll(async () => (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n)
        .toBeGreaterThan(0);
      clock.at = DUE;
    });
    expect(await errorCode(await pending)).toBe("deadline_passed");
    expect(await db.entryAttachment.count()).toBe(0);
  });

  it("마감을 앞당기는 동안 기다린 쓰기는 새 마감으로 판정한다", async () => {
    const t = await template({ dueAt: LATER });
    const e = await entryOf(t.id);
    let pending!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      pending = save(st1, e.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.sheetTemplate.update({ where: { id: t.id }, data: { dueAt: new Date(BEFORE.getTime() - 1000) } });
    });
    expect(await errorCode(await pending)).toBe("deadline_passed");
  });
});

describe("교사: 마감 지정", () => {
  it("KST 분 단위 시각을 저장하고 감사에 남긴다. null이면 마감과 연장을 지운다", async () => {
    const t = await template({ dueAt: null });
    const res = await setTemplate(t.id, { dueAt: DUE_KST });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ template: { dueAt: DUE.toISOString(), version: 1 } });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: "template.update" } })).toMatchObject({ meta: { fields: ["due_at"], dueAt: DUE.toISOString() } });
    await extend(t.id, world.studentA1.id);
    expect((await setTemplate(t.id, { dueAt: null })).status).toBe(200);
    expect(await db.sheetDueExtension.count()).toBe(0);
  });

  it.each(["2027-04-12", "2027-04-12T10:00", "2027-02-30T10:00:00+09:00", "2027-04-12T24:00:00+09:00", "", 5])("잘못된 시각 %j는 400", async (dueAt) => {
    expect((await setTemplate((await template({ dueAt: null })).id, { dueAt })).status).toBe(400);
  });

  it("포트폴리오·관찰기록 표에는 둘 수 없고, 마감이 있는 템플릿은 그런 표로 바꿀 수 없다", async () => {
    const portfolio: TemplateSchema = { ...SCHEMA, mode: "portfolio", rowMode: "growable", rowCount: undefined };
    const observation: TemplateSchema = { ...SCHEMA, columns: [{ key: "obs", label: "관찰", type: "text", teacherOnly: true }] };
    for (const schema of [portfolio, observation]) {
      const t = await template({ schema, dueAt: null });
      expect((await setTemplate(t.id, { dueAt: DUE_KST })).status).toBe(400);
    }
    const t = await template();
    expect((await setTemplate(t.id, { schema: portfolio })).status).toBe(400);
    expect((await setTemplate(t.id, { schema: portfolio, dueAt: null })).status).toBe(200);
    await expect(db.sheetTemplate.update({ where: { id: t.id }, data: { dueAt: DUE } })).rejects.toThrow(/sheet_templates_due_assessment_only/);
  });

  it("같은 강좌 복제와 라이브러리 복사는 마감·연장을 가져가지 않는다", async () => {
    const t = await template();
    await extend(t.id, world.studentA1.id);
    expect((await call(duplicatePost, "POST", "/x", { as: sA, params: { courseId: cid(), templateId: t.id }, empty: true })).status).toBe(201);
    const courseB = world.courseB.id;
    expect((await call(libraryCopyPost, "POST", "/x", { as: sB, params: { courseId: courseB }, body: { kind: "template", id: t.id } })).status).toBe(201);
    const copies = await db.sheetTemplate.findMany({ where: { copiedFromId: t.id } });
    expect(copies.map((c) => c.dueAt)).toEqual([null, null]);
    expect(await db.sheetDueExtension.count()).toBe(1);
  });
});

describe("교사: 학생별 연장", () => {
  it("주고(덮어쓰고) 취소하며 감사 target은 학생 id다. 엔트리는 만들지 않는다", async () => {
    const t = await template();
    expect((await putExtension(sA, t.id, world.studentA1.id, "2027-04-12T10:30:00+09:00")).status).toBe(200);
    const res = await putExtension(sA, t.id, world.studentA1.id);
    expect(await json(res)).toEqual({ extension: { studentId: world.studentA1.id, until: LATER.toISOString() } });
    expect(await db.sheetDueExtension.findMany()).toEqual([expect.objectContaining({ studentId: world.studentA1.id, untilAt: LATER })]);
    expect(await db.sheetEntry.count()).toBe(0);
    const list = await json<{ template: { dueAt: string }; entries: { studentId: string; extendedUntil: string | null; dueAt: string }[] }>(
      await call(entriesGet, "GET", "/x", { as: sA, params: { courseId: cid(), templateId: t.id } }),
    );
    expect(list.template.dueAt).toBe(DUE.toISOString());
    expect(list.entries.find((e) => e.studentId === world.studentA1.id)).toMatchObject({ extendedUntil: LATER.toISOString(), dueAt: LATER.toISOString() });
    expect(list.entries.find((e) => e.studentId === world.studentA2.id)).toMatchObject({ extendedUntil: null, dueAt: DUE.toISOString() });
    expect((await dropExtension(sA, t.id, world.studentA1.id)).status).toBe(200);
    expect(await db.sheetDueExtension.count()).toBe(0);
    const audits = await db.auditLog.findMany({ where: { action: { startsWith: "sheet.extend" } }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => [a.action, a.target])).toEqual([["sheet.extend", world.studentA1.id], ["sheet.extend", world.studentA1.id], ["sheet.extend_cancel", world.studentA1.id]]);
    expect(audits[1].meta).toEqual({ templateId: t.id, studentNumber: world.studentA1.number, until: LATER.toISOString() });
  });

  it("남의 교사 403, 학생 401·403, 남의 강좌 학생·비활성 학생 404, 마감 없는 템플릿 409, 다른 강좌 템플릿 404", async () => {
    const t = await template();
    expect((await putExtension(sB, t.id, world.studentA1.id)).status).toBe(403);
    expect([401, 403]).toContain((await putExtension(st1, t.id, world.studentA1.id)).status);
    expect((await putExtension(sA, t.id, world.studentB1.id)).status).toBe(404);
    await db.student.update({ where: { id: world.studentA2.id }, data: { status: "inactive" } });
    expect((await putExtension(sA, t.id, world.studentA2.id)).status).toBe(404);
    expect(await errorCode(await putExtension(sA, (await template({ dueAt: null })).id, world.studentA1.id))).toBe("no_deadline");
    expect((await putExtension(sA, (await template({ courseId: world.courseB.id })).id, world.studentA1.id)).status).toBe(404);
    expect(await db.sheetDueExtension.count()).toBe(0);
    // 남의 강좌의 연장은 내 경로로 지워지지 않는다
    const other = await template({ courseId: world.courseB.id });
    await extend(other.id, world.studentB1.id);
    await dropExtension(sA, other.id, world.studentB1.id);
    expect(await db.sheetDueExtension.count()).toBe(1);
  });

  it("비활성이 된 학생의 연장도 지울 수 있다", async () => {
    const t = await template();
    await extend(t.id, world.studentA2.id);
    await db.student.update({ where: { id: world.studentA2.id }, data: { status: "inactive" } });
    expect((await dropExtension(sA, t.id, world.studentA2.id)).status).toBe(200);
    expect(await db.sheetDueExtension.count()).toBe(0);
  });

  it("읽기 전용 학년도는 409", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
    const student = await makeStudent({ course, number: 1 });
    const t = await template({ courseId: course.id });
    expect(await errorCode(await putExtension(sA, t.id, student.id, LATER_KST, course.id))).toBe("read_only");
    await db.sheetTemplate.deleteMany({ where: { courseId: course.id } });
    await db.student.delete({ where: { id: student.id } });
    await db.course.delete({ where: { id: course.id } });
  });
});

describe("재작성 허용", () => {
  it("실제 마감이 지났으면 extendUntil 없이 409이고, 주면 draft와 연장을 함께 만든다", async () => {
    const t = await template();
    const e = await entryOf(t.id, world.studentA1.id, { status: "submitted" });
    clock.at = DUE;
    for (const body of [undefined, {}, { extendUntil: DUE_KST }]) expect(await errorCode(await reopen(e.id, body))).toBe("extension_required");
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("submitted");
    expect((await reopen(e.id, { extendUntil: LATER_KST })).status).toBe(200);
    expect((await save(st1, e.id, "다시", 2)).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: { in: ["sheet.reopen", "sheet.extend"] } } })).toBe(2);
  });

  it("버전이 다르면 마감보다 먼저 409 version_conflict이고 연장도 쓰지 않는다(이슈 367)", async () => {
    const e = await entryOf((await template()).id, world.studentA1.id, { status: "submitted" });
    clock.at = DUE;
    for (const body of [undefined, { extendUntil: LATER_KST }]) expect(await errorCode(await reopen(e.id, body, '"9"'))).toBe("version_conflict");
    expect(await db.sheetDueExtension.count()).toBe(0);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("submitted");
    expect(await errorCode(await reopen(e.id, undefined, '"1"'))).toBe("extension_required");
    expect((await reopen(e.id, { extendUntil: LATER_KST }, '"1"')).status).toBe(200);
  });

  it("마감이 남았거나 이미 연장돼 있으면 그대로 된다", async () => {
    const t = await template();
    const e1 = await entryOf(t.id, world.studentA1.id, { status: "submitted" });
    expect((await reopen(e1.id)).status).toBe(200);
    const e2 = await entryOf(t.id, world.studentA2.id, { status: "submitted" });
    await extend(t.id, world.studentA2.id);
    clock.at = DUE;
    expect((await reopen(e2.id)).status).toBe(200);
  });
});

describe("학생 access 응답의 deadlines", () => {
  it("게시·미보관 과제만, 내 연장을 반영해 싣는다. 탭이 닫히면 빈 객체, 교사 응답에는 없다", async () => {
    const shown = await template();
    await template({ published: false });
    await template({ archivedAt: BEFORE });
    await template({ dueAt: null });
    await template({ courseId: world.courseB.id });
    await extend(shown.id, world.studentA1.id);
    expect((await access(st1)).deadlines).toEqual({ [shown.id]: LATER.toISOString() });
    expect((await access(st2)).deadlines).toEqual({ [shown.id]: DUE.toISOString() });
    const teacher = await json<Record<string, unknown>>(await call(teacherAccessGet, "GET", "/x", { as: sA, params: { courseId: cid() } }));
    expect(teacher).not.toHaveProperty("deadlines");
    await closeToday();
    expect((await access(st1)).deadlines).toEqual({});
  });
});

describe("교사 엔트리 보기의 실제 마감", () => {
  it("연장을 반영한 마감을 싣고, 마감이 없으면 null", async () => {
    const t = await template();
    const e = await entryOf(t.id);
    const read = async () => (await getTeacherEntry(world.teacherA.id, cid(), e.id)).entry.dueAt;
    expect(await read()).toBe(DUE.toISOString());
    await extend(t.id, world.studentA1.id);
    expect(await read()).toBe(LATER.toISOString());
    await db.sheetTemplate.update({ where: { id: t.id }, data: { dueAt: null } });
    expect(await read()).toBeNull();
  });
});
