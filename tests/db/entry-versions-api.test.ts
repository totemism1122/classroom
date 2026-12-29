import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as versionGet } from "@/app/api/courses/[courseId]/entries/[entryId]/versions/[versionId]/route";
import { GET as versionsGet } from "@/app/api/courses/[courseId]/entries/[entryId]/versions/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as restorePost } from "@/app/api/courses/[courseId]/entries/[entryId]/versions/[versionId]/restore/route";
import { db } from "@/lib/db";
import { addDays, seoulParts, toTimeColumn, weekdayOfDate } from "@/lib/time";
import { createSession } from "@/modules/auth/session";
import { saveEntryChanges } from "@/modules/sheets/entries";
import { restoreVersion } from "@/modules/sheets/restore";
import type { TemplateSchema } from "@/modules/sheets/types";
import { newEntryStorageKey } from "@/modules/files/storage";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// ADR 0035 4절(이슈 259): 저장본 목록·미리 보기의 노출과 시간 규칙.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let world: World;
let st1: string;
let st2: string;
let stB: string;
beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  cookie.token = undefined;
  await resetRuntime();
  await db.sheetEntry.deleteMany();
  await db.sheetTemplate.deleteMany();
  await db.accessWindow.deleteMany();
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  st2 = (await createSession({ studentId: world.studentA2.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

const SECRET = "새면-안-되는-값";
const schema = (mode: "assessment" | "portfolio"): TemplateSchema => ({
  version: 1,
  mode,
  layout: "rows",
  rowMode: "growable",
  columns: [
    { key: "memo", label: "메모", type: "text" },
    { key: "hid", label: "숨긴열이름", type: "text", hidden: true },
    { key: "sec", label: "교사열이름", type: "text", teacherOnly: true },
  ],
});
const rows = (memo: string) => ({ rows: [{ id: "r1", cells: { memo, hid: SECRET, gone: SECRET } }] });

async function seed(mode: "assessment" | "portfolio" = "portfolio") {
  const studentId = world.studentA1.id;
  const template = await db.sheetTemplate.create({ data: { courseId: world.courseA.id, title: "표", mode, schemaJson: schema(mode) as never, version: 1, published: true } });
  const teacher = { rows: [{ id: "r1", cells: { sec: SECRET } }] };
  const entry = await db.sheetEntry.create({ data: { templateId: template.id, studentId, status: "draft", version: 5, dataJson: rows("지금") as never, teacherJson: teacher as never, score: 87.5, lastSavedAt: new Date() } });
  const version = (n: number, reason: "periodic" | "submit" | "reopen" | "grade" | "regrade", at = new Date(Date.UTC(2026, 11, n))) =>
    db.sheetEntryVersion.create({ data: { entryId: entry.id, studentId, version: n, reason, dataJson: rows(`v${n}`) as never, teacherJson: teacher as never, status: "draft", score: 87.5, createdAt: at } });
  return { entry, periodic: await version(1, "periodic"), submit: await version(2, "submit"), reopen: await version(3, "reopen"), grade: await version(4, "grade", new Date()) };
}

const list = (entryId: string, { as = st1, student = world.studentA1.id, course = world.courseA.id } = {}) =>
  call(versionsGet, "GET", `/api/courses/${course}/entries/${entryId}/versions`, { as, params: { courseId: course, entryId }, headers: { "x-student-id": student } });
const preview = (entryId: string, versionId: string, { as = st1, student = world.studentA1.id, course = world.courseA.id } = {}) =>
  call(versionGet, "GET", `/api/courses/${course}/entries/${entryId}/versions/${versionId}`, { as, params: { courseId: course, entryId, versionId }, headers: { "x-student-id": student } });

describe("저장본 목록·미리 보기", () => {
  it("periodic·submit·restore만 새것부터 주고, 미리 보기는 되돌린 결과를 학생 열만 준다", async () => {
    const s = await seed();
    expect(await json(await list(s.entry.id))).toEqual({
      versions: [
        { id: s.submit.id, savedAt: "2026-12-02T00:00:00.000Z", submitted: true, beforeRestore: false },
        { id: s.periodic.id, savedAt: "2026-12-01T00:00:00.000Z", submitted: false, beforeRestore: false },
      ],
    });
    const res = await preview(s.entry.id, s.periodic.id);
    expect(await json(res)).toEqual({ version: 5, savedAt: "2026-12-01T00:00:00.000Z", rows: [{ id: "r1", cells: { memo: "v1" } }], skipped: [], rowNotes: {}, changedCells: [{ rowId: "r1", key: "memo" }], removedRows: [], addedRows: 0, reordered: false, tooManyRows: false, tooLarge: false });
    expect(await db.sheetEntry.findUniqueOrThrow({ where: { id: s.entry.id } })).toMatchObject({ version: 5, dataJson: rows("지금") });
  });

  it("점수·교사 값·숨긴 열·삭제한 열은 어느 응답에도 없다", async () => {
    const s = await seed();
    for (const res of [await list(s.entry.id), await preview(s.entry.id, s.periodic.id)]) {
      const body = await res.text();
      for (const secret of [SECRET, "숨긴열이름", "교사열이름", "87.5", "teacher", "score", '"hid"', '"sec"', '"gone"']) expect(body).not.toContain(secret);
    }
  });

  it("남의 엔트리, 다른 강좌, 다른 사유·없는·형식이 틀린 저장본은 403이고, 기대 학생이 다르면 409다", async () => {
    const s = await seed();
    expect((await list(s.entry.id, { as: st2, student: world.studentA2.id })).status).toBe(403);
    expect((await preview(s.entry.id, s.periodic.id, { as: st2, student: world.studentA2.id })).status).toBe(403);
    expect((await list(s.entry.id, { as: stB, student: world.studentB1.id, course: world.courseB.id })).status).toBe(403);
    for (const id of [s.reopen.id, s.grade.id, s.entry.id, "x"]) expect((await preview(s.entry.id, id)).status).toBe(403);
    expect(await errorCode(await list(s.entry.id, { student: world.studentA2.id }))).toBe("session_changed");
  });

  it("닫힌 시간에 포트폴리오는 읽히고 수행평가는 423이다", async () => {
    const tomorrow = weekdayOfDate(addDays(seoulParts(new Date()).date, 1));
    for (const mode of ["portfolio", "assessment"] as const) {
      await db.accessWindow.create({ data: { courseId: world.courseA.id, tab: mode, weekday: tomorrow, startTime: toTimeColumn(9 * 3600), endTime: toTimeColumn(10 * 3600) } });
    }
    const portfolio = await seed("portfolio");
    expect((await list(portfolio.entry.id)).status).toBe(200);
    expect((await preview(portfolio.entry.id, portfolio.periodic.id)).status).toBe(200);
    const assessment = await seed("assessment");
    for (const res of [await list(assessment.entry.id), await preview(assessment.entry.id, assessment.periodic.id)]) {
      expect(res.status).toBe(423);
      expect(await errorCode(res)).toBe("closed");
    }
  });
});

describe("되돌리기", () => {
  const scope = () => ({ studentId: world.studentA1.id, courseId: world.courseA.id });
  const restore = (entryId: string, versionId: string, version: number | null, { as = st1, origin }: { as?: string; origin?: string } = {}) =>
    call(restorePost, "POST", `/api/courses/${world.courseA.id}/entries/${entryId}/versions/${versionId}/restore`, {
      as,
      origin,
      empty: true,
      params: { courseId: world.courseA.id, entryId, versionId },
      headers: { "x-student-id": world.studentA1.id, ...(version === null ? {} : { "if-match": `"${version}"` }) },
    });
  const entryOf = (id: string) => db.sheetEntry.findUniqueOrThrow({ where: { id } });
  const versionsOf = (entryId: string, reason: "periodic" | "submit" | "restore") => db.sheetEntryVersion.findMany({ where: { entryId, reason }, orderBy: { version: "asc" } });
  const memo = (value: string) => ({ cells: [{ rowId: "r1", key: "memo", value }], rows: { add: [], remove: [], order: [] } });
  const attach = (entryId: string, rowId: string) =>
    db.entryAttachment.create({ data: { entryId, studentId: world.studentA1.id, columnKey: "memo", rowId, storageKey: newEntryStorageKey(), originalName: "a.png", mime: "image/png", size: 1, sha256: "a".repeat(64) } });

  it("저장본의 학생 칸을 넣고 직전 상태를 restore로 남기며, 직전으로 다시 되돌리면 원래와 같다", async () => {
    const s = await seed();
    const original = (await entryOf(s.entry.id)).dataJson;
    const res = await restore(s.entry.id, s.periodic.id, 5);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"6"');
    const body = await res.text();
    for (const secret of [SECRET, "87.5"]) expect(body).not.toContain(secret);
    expect(await entryOf(s.entry.id)).toMatchObject({ version: 6, status: "draft", dataJson: rows("v1") });
    const [before] = await versionsOf(s.entry.id, "restore");
    expect(before).toMatchObject({ version: 5, dataJson: original });
    const listed = await json<{ versions: { id: string; beforeRestore: boolean }[] }>(await list(s.entry.id));
    expect(listed.versions[0]).toMatchObject({ id: before.id, beforeRestore: true });
    expect((await restore(s.entry.id, before.id, 6)).status).toBe(200);
    expect((await entryOf(s.entry.id)).dataJson).toEqual(original);
  });

  it("같은 내용이면 쓰지 않고 저장본도 남기지 않는다", async () => {
    const s = await seed();
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { dataJson: rows("v1") as never } });
    expect((await restore(s.entry.id, s.periodic.id, 5)).status).toBe(200);
    expect((await entryOf(s.entry.id)).version).toBe(5);
    expect(await versionsOf(s.entry.id, "restore")).toHaveLength(0);
  });

  it("고치고 되돌리기를 60번 해도 periodic·submit은 그대로이고 restore는 최근 10개만 남는다", async () => {
    const s = await seed();
    const at = new Date(Date.UTC(2026, 11, 2, 0, 1));
    let version = 5;
    for (let n = 0; n < 60; n++) {
      await saveEntryChanges(scope(), s.entry.id, version++, memo(`고침${n}`), at);
      await restoreVersion(scope(), s.entry.id, s.periodic.id, version++, at);
    }
    expect((await versionsOf(s.entry.id, "periodic")).map((v) => v.id)).toEqual([s.periodic.id]);
    expect(await versionsOf(s.entry.id, "submit")).toHaveLength(1);
    const kept = await versionsOf(s.entry.id, "restore");
    expect(kept).toHaveLength(10);
    expect(kept.at(-1)!.version).toBe(version - 1);
  });

  it("periodic의 10분 기준은 restore 저장본을 보지 않는다", async () => {
    const s = await seed();
    const at = new Date(Date.UTC(2026, 11, 2, 1));
    await db.sheetEntryVersion.updateMany({ where: { entryId: s.entry.id }, data: { createdAt: new Date(at.getTime() - 3_600_000) } });
    await restoreVersion(scope(), s.entry.id, s.periodic.id, 5, at); // 직전 상태(restore)를 남긴 바로 그 쓰기
    expect((await versionsOf(s.entry.id, "periodic")).map((v) => v.version)).toEqual([1, 6]);
  });

  it("버전이 다르면 409이고, 동시에 두 번 눌러도 한 번만 바뀐다", async () => {
    const s = await seed();
    await call(entryPatch, "PATCH", `/api/courses/${world.courseA.id}/entries/${s.entry.id}`, { as: st1, params: { courseId: world.courseA.id, entryId: s.entry.id }, headers: { "x-student-id": world.studentA1.id, "if-match": '"5"' }, body: { cells: [{ rowId: "r1", key: "memo", value: "다른 탭" }] } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("version_conflict");
    expect((await entryOf(s.entry.id)).dataJson).toEqual(rows("다른 탭"));
    expect(await versionsOf(s.entry.id, "restore")).toHaveLength(0);
    const twice = await Promise.all([restore(s.entry.id, s.periodic.id, 6), restore(s.entry.id, s.periodic.id, 6)]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await entryOf(s.entry.id)).version).toBe(7);
    expect(await versionsOf(s.entry.id, "restore")).toHaveLength(1);
  });

  it("If-Match 없음 400, 다른 사이트 403, 남의 학생 403, 안 보이는 저장본 403: DB 그대로", async () => {
    const s = await seed();
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, null))).toBe("if_match_required");
    expect((await restore(s.entry.id, s.periodic.id, 5, { origin: "https://evil.example" })).status).toBe(403);
    expect((await restore(s.entry.id, s.periodic.id, 5, { as: stB })).status).toBe(403);
    expect((await restore(s.entry.id, s.grade.id, 5)).status).toBe(403);
    expect(await entryOf(s.entry.id)).toMatchObject({ version: 5, dataJson: rows("지금") });
  });

  it("닫힌 시간 423, 마감 뒤 423(보기는 된다), 제출 뒤 403, 읽기 전용 학년도 409", async () => {
    const s = await seed("assessment");
    const tomorrow = weekdayOfDate(addDays(seoulParts(new Date()).date, 1));
    await db.accessWindow.create({ data: { courseId: world.courseA.id, tab: "assessment", weekday: tomorrow, startTime: toTimeColumn(9 * 3600), endTime: toTimeColumn(10 * 3600) } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("closed");
    await db.accessWindow.deleteMany();
    await db.sheetTemplate.update({ where: { id: s.entry.templateId }, data: { dueAt: new Date(Date.now() - 1000) } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("deadline_passed");
    expect((await preview(s.entry.id, s.periodic.id)).status).toBe(200);
    await db.sheetTemplate.update({ where: { id: s.entry.templateId }, data: { dueAt: null } });
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { status: "submitted", submittedAt: new Date() } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("entry_locked");
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { status: "draft", submittedAt: null } });
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("read_only");
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: false } });
    expect(await entryOf(s.entry.id)).toMatchObject({ version: 5, dataJson: rows("지금") });
  });

  it("500행 초과는 400, 1MiB 초과는 413이고 DB 그대로다", async () => {
    const s = await seed();
    await attach(s.entry.id, "r1"); // 첨부가 있는 행은 남으므로 501행이 된다
    const many = (n: number, text: string) => ({ rows: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, cells: { memo: text } })) });
    await db.sheetEntryVersion.update({ where: { id: s.periodic.id }, data: { dataJson: many(500, "x") as never } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("too_many_rows");
    await db.sheetEntryVersion.update({ where: { id: s.periodic.id }, data: { dataJson: many(499, "가".repeat(500)) as never } });
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { dataJson: { rows: [{ id: "r1", cells: { hid: "나".repeat(200_000) } }] } as never } });
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, 5))).toBe("entry_too_large");
    expect((await entryOf(s.entry.id)).version).toBe(5);
    expect(await versionsOf(s.entry.id, "restore")).toHaveLength(0);
  });

  it("첨부가 있는 행(숨긴 사진 열, 칸에 붙기 전 업로드)은 지우지 않아 첨부 행이 남는다", async () => {
    const s = await seed();
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "지금" } }, { id: "r2", cells: { memo: "붙기 전" } }] } as never } });
    const file = await attach(s.entry.id, "r2");
    expect((await restore(s.entry.id, s.periodic.id, 5)).status).toBe(200);
    expect(((await entryOf(s.entry.id)).dataJson as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(await db.entryAttachment.count({ where: { id: file.id } })).toBe(1);
  });
});

describe("되돌리기의 방어(ADR 0035)", () => {
  const scope = () => ({ studentId: world.studentA1.id, courseId: world.courseA.id });
  const restore = (entryId: string, versionId: string, student = world.studentA1.id) =>
    call(restorePost, "POST", `/api/courses/${world.courseA.id}/entries/${entryId}/versions/${versionId}/restore`, {
      as: st1,
      empty: true,
      params: { courseId: world.courseA.id, entryId, versionId },
      headers: { "x-student-id": student, "if-match": '"5"' },
    });

  it("내 다른 표의 저장본 id로는 볼 수도 되돌릴 수도 없다", async () => {
    const [mine, other] = [await seed(), await seed()];
    expect((await preview(mine.entry.id, other.periodic.id)).status).toBe(403);
    expect((await restore(mine.entry.id, other.periodic.id)).status).toBe(403);
  });

  it("지금 version의 저장본이 이미 있으면 그것이 직전 상태다: 새로 남기지 않고 되돌린다", async () => {
    const s = await seed();
    await db.sheetEntryVersion.create({ data: { entryId: s.entry.id, studentId: world.studentA1.id, version: 5, reason: "periodic", dataJson: rows("지금") as never, teacherJson: {}, status: "draft" } });
    await expect(restoreVersion(scope(), s.entry.id, s.periodic.id, 5)).resolves.toMatchObject({ version: 6 });
    expect(await db.sheetEntryVersion.count({ where: { entryId: s.entry.id, reason: "restore" } })).toBe(0);
  });

  it("화면이 기대하는 학생이 아니면 미리 보기와 되돌리기 모두 거절하고 DB는 그대로다", async () => {
    const s = await seed();
    const other = world.studentA2.id;
    expect(await errorCode(await preview(s.entry.id, s.periodic.id, { student: other }))).toBe("session_changed");
    expect(await errorCode(await restore(s.entry.id, s.periodic.id, other))).toBe("session_changed");
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: s.entry.id } })).version).toBe(5);
  });

  it("미리 보기는 바뀌는 칸·지워지는 행을 말하고 숨긴 열은 세지 않는다", async () => {
    const s = await seed();
    await db.sheetEntry.update({ where: { id: s.entry.id }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "지금", hid: "다른 숨김" } }, { id: "r2", cells: { memo: "새 행" } }] } as never } });
    const body = await json<Record<string, unknown>>(await preview(s.entry.id, s.periodic.id));
    expect(body).toMatchObject({ changedCells: [{ rowId: "r1", key: "memo" }], removedRows: [2], addedRows: 0, reordered: false });
  });
});
