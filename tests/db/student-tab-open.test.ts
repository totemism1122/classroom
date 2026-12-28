import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as attachmentGet } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { GET as materialsGet } from "@/app/api/courses/[courseId]/materials/route";
import { GET as answerGet } from "@/app/api/courses/[courseId]/problems/[problemId]/answer/route";
import { GET as problemsGet } from "@/app/api/courses/[courseId]/units/[unitId]/problems/route";
import { GET as templatesGet } from "@/app/api/courses/[courseId]/templates/route";
import { GET as unitsGet } from "@/app/api/courses/[courseId]/units/route";
import { db } from "@/lib/db";
import { addDays, seoulParts, toDateColumn, toTimeColumn, weekdayOfDate } from "@/lib/time";
import type { AccessTab } from "@/modules/access";
import { createSession } from "@/modules/auth/session";
import { newEntryStorageKey, pathForKey } from "@/modules/files/storage";
import type { MyEntry } from "@/modules/sheets/entries";
import type { StudentTemplate } from "@/modules/sheets/templates";
import type { TemplateSchema } from "@/modules/sheets/types";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// ADR 0024 2절: 학생 탭 라우트의 시간 밖 규칙을 실제 isOpen(실제 DB의 시간표)으로 본다. 다른 db 시험은 isOpen을 열림 고정으로 대체하지만 여기서는 대체하지 않는다.
// 수행평가 탭은 읽기도 막는다(목록은 항목을 빼고 closedTabs를 싣는다, 한 건 읽기는 423). 포트폴리오·자료·문항은 시간 밖에도 읽는다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));

let world: World;
let filesDir: string;
let st1: string;
let stB: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-tab-open-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

const courseId = () => world.courseA.id;

const SCHEMA: TemplateSchema = { version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 1, columns: [{ key: "memo", label: "메모", type: "text" }] };
const seedTemplate = (mode: "assessment" | "portfolio", course = courseId()) =>
  db.sheetTemplate.create({ data: { courseId: course, title: `${mode} 표`, mode, schemaJson: { ...SCHEMA, mode } as never, version: 1, published: true } });
const seedEntry = (templateId: string, studentId: string) =>
  db.sheetEntry.create({ data: { templateId, studentId, status: "draft", dataJson: { rows: [{ id: "r1", cells: { memo: "안녕" } }] } as never, teacherJson: {}, lastSavedAt: new Date() } });
const seedAttachment = async (entryId: string, studentId: string) => {
  const storageKey = newEntryStorageKey();
  mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
  writeFileSync(pathForKey(storageKey), Buffer.from("png-bytes"));
  return db.entryAttachment.create({ data: { entryId, studentId, columnKey: "photo", rowId: "r1", storageKey, originalName: "a.png", mime: "image/png", size: 9, sha256: "b".repeat(64) } });
};

// 시간 밖 만들기: 오늘이 아닌 요일(내일)에만 열리는 시간표. 지금(실제 시각)과 상관없이 오늘은 닫혀 있다.
const closeTab = (tab: AccessTab, course = courseId()) => {
  const tomorrow = weekdayOfDate(addDays(seoulParts(new Date()).date, 1));
  return db.accessWindow.create({ data: { courseId: course, tab, weekday: tomorrow, startTime: toTimeColumn(9 * 3600), endTime: toTimeColumn(10 * 3600) } });
};
const manualOpen = (tab: AccessTab) => db.manualOpen.create({ data: { courseId: courseId(), tab, untilAt: new Date(Date.now() + 3_600_000), createdAt: new Date() } });
const todayOverride = (tab: AccessTab, mode: "open" | "closed") =>
  db.accessOverride.create({ data: { courseId: courseId(), tab, onDate: toDateColumn(seoulParts(new Date()).date), mode } });

const templates = (as = st1) => call(templatesGet, "GET", `/api/courses/${courseId()}/templates`, { as, params: { courseId: courseId() } });
const mine = (as = st1) => call(mineGet, "GET", `/api/courses/${courseId()}/entries/mine`, { as, params: { courseId: courseId() }, headers: { "x-student-id": world.studentA1.id } }); // 화면처럼 기대 학생 헤더를 싣는다
const attachment = (entryId: string, attachmentId: string, as = st1) =>
  call(attachmentGet, "GET", `/api/courses/${courseId()}/entries/${entryId}/attachments/${attachmentId}`, { as, params: { courseId: courseId(), entryId, attachmentId } });

describe("수행평가 목록은 시간 밖에 항목을 빼고 closedTabs를 싣는다 (GET templates·entries/mine)", () => {
  it("열려 있으면(시간표 없음) 두 탭 항목이 모두 오고 closedTabs는 빈 배열", async () => {
    await seedTemplate("assessment");
    await seedTemplate("portfolio");
    const t = await json<{ templates: StudentTemplate[]; closedTabs: string[] }>(await templates());
    expect(t.templates.map((x) => x.mode).sort()).toEqual(["assessment", "portfolio"]);
    expect(t.closedTabs).toEqual([]);
    const m = await json<{ entries: MyEntry[]; closedTabs: string[] }>(await mine());
    expect(m.entries.map((x) => x.template.mode).sort()).toEqual(["assessment", "portfolio"]);
    expect(m.closedTabs).toEqual([]);
  });

  it("assessment가 닫혀 있으면 그 항목만 빠지고(포트폴리오는 그대로) 200이며 closedTabs가 실린다", async () => {
    await seedTemplate("assessment");
    await seedTemplate("portfolio");
    await closeTab("assessment");
    const t = await templates();
    expect(t.status).toBe(200);
    const tBody = await json<{ templates: StudentTemplate[]; closedTabs: string[] }>(t);
    expect(tBody.templates.map((x) => x.mode)).toEqual(["portfolio"]);
    expect(tBody.closedTabs).toEqual(["assessment"]);
    const mBody = await json<{ entries: MyEntry[]; closedTabs: string[] }>(await mine());
    expect(mBody.entries.map((x) => x.template.mode)).toEqual(["portfolio"]);
    expect(mBody.closedTabs).toEqual(["assessment"]);
  });

  it("portfolio만 닫혀 있으면 목록은 그대로다 (포트폴리오 읽기는 시간 밖에도 허용)", async () => {
    await seedTemplate("assessment");
    await seedTemplate("portfolio");
    await closeTab("portfolio");
    const body = await json<{ entries: MyEntry[]; closedTabs: string[] }>(await mine());
    expect(body.entries.map((x) => x.template.mode).sort()).toEqual(["assessment", "portfolio"]);
    expect(body.closedTabs).toEqual([]);
  });

  it("manual_open이면 닫힌 시간표에도 즉시 열리고, 오늘 override closed면 시간표가 없어도 닫힌다", async () => {
    await seedTemplate("assessment");
    await closeTab("assessment");
    await manualOpen("assessment");
    expect((await json<{ closedTabs: string[] }>(await mine())).closedTabs).toEqual([]);
    expect((await json<{ templates: unknown[] }>(await templates())).templates).toHaveLength(1);
    await db.manualOpen.deleteMany();
    await db.accessWindow.deleteMany();
    await todayOverride("assessment", "closed");
    const body = await json<{ templates: unknown[]; closedTabs: string[] }>(await templates());
    expect(body).toMatchObject({ templates: [], closedTabs: ["assessment"] });
  });

  it("다른 강좌의 시간표는 이 강좌에 영향이 없다", async () => {
    await seedTemplate("assessment");
    await closeTab("assessment", world.courseB.id);
    expect((await json<{ closedTabs: string[] }>(await mine())).closedTabs).toEqual([]);
  });
});

describe("수행평가 첨부 읽기 (GET entries/:entryId/attachments/:attachmentId)", () => {
  it("assessment 엔트리의 첨부는 시간 밖에 423 closed, 열리면 200. 이미 저장된 엔트리·첨부는 그대로다", async () => {
    const t = await seedTemplate("assessment");
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await seedAttachment(e.id, world.studentA1.id);
    expect((await attachment(e.id, a.id)).status).toBe(200);
    await closeTab("assessment");
    const closed = await attachment(e.id, a.id);
    expect(closed.status).toBe(423);
    expect(await errorCode(closed)).toBe("closed");
    expect(await db.sheetEntry.count({ where: { id: e.id, status: "draft" } })).toBe(1);
    expect(await db.entryAttachment.count({ where: { id: a.id } })).toBe(1);
    await manualOpen("assessment");
    expect((await attachment(e.id, a.id)).status).toBe(200);
  });

  it("portfolio 엔트리의 첨부는 portfolio가 닫혀 있어도(assessment가 닫혀 있어도) 읽는다", async () => {
    const t = await seedTemplate("portfolio");
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await seedAttachment(e.id, world.studentA1.id);
    await closeTab("portfolio");
    await closeTab("assessment");
    expect((await attachment(e.id, a.id)).status).toBe(200);
  });

  it("남의 첨부·다른 강좌 학생은 닫힌 시간에도 423이 아니라 403이다 (존재가 새지 않는다)", async () => {
    const t = await seedTemplate("assessment");
    const e = await seedEntry(t.id, world.studentA2.id);
    const a = await seedAttachment(e.id, world.studentA2.id);
    await closeTab("assessment");
    expect((await attachment(e.id, a.id, st1)).status).toBe(403);
    expect((await attachment(e.id, a.id, stB)).status).toBe(403);
    const mineEntry = await seedEntry((await seedTemplate("assessment")).id, world.studentA1.id);
    expect((await attachment(mineEntry.id, "00000000-0000-4000-8000-000000000000")).status).toBe(423); // 내 엔트리의 없는 첨부는 닫힌 시간이면 423, 열리면 403
    await manualOpen("assessment");
    expect((await attachment(mineEntry.id, "00000000-0000-4000-8000-000000000000")).status).toBe(403);
  });
});

describe("자료·문항은 시간 밖에도 읽는다 (ADR 0024 2절)", () => {
  it("materials·problems 탭이 닫혀 있어도 자료 목록·소단원 목록은 200", async () => {
    await closeTab("materials");
    await closeTab("problems");
    expect((await call(materialsGet, "GET", `/api/courses/${courseId()}/materials`, { as: st1, params: { courseId: courseId() } })).status).toBe(200);
    expect((await call(unitsGet, "GET", `/api/courses/${courseId()}/units`, { as: st1, params: { courseId: courseId() } })).status).toBe(200);
  });

  it("problems가 닫혀 있어도 문항 목록·정답 GET은 200", async () => {
    const unit = await db.unit.create({ data: { courseId: courseId(), chapter: "1", section: "1-1", title: "단원", sort: 1 } });
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "공개", published: true } });
    await closeTab("problems");
    const list = await call(problemsGet, "GET", `/api/courses/${courseId()}/units/${unit.id}/problems`, { as: st1, params: { courseId: courseId(), unitId: unit.id } });
    expect(list.status).toBe(200);
    const answer = await call(answerGet, "GET", `/api/courses/${courseId()}/problems/${problem.id}/answer`, { as: st1, params: { courseId: courseId(), problemId: problem.id } });
    expect(answer.status).toBe(200);
  });
});
