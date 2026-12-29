import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as versionGet } from "@/app/api/courses/[courseId]/entries/[entryId]/versions/[versionId]/route";
import { GET as versionsGet } from "@/app/api/courses/[courseId]/entries/[entryId]/versions/route";
import { db } from "@/lib/db";
import { addDays, seoulParts, toTimeColumn, weekdayOfDate } from "@/lib/time";
import { createSession } from "@/modules/auth/session";
import type { TemplateSchema } from "@/modules/sheets/types";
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
  const version = (n: number, reason: "periodic" | "submit" | "reopen" | "grade" | "regrade") =>
    db.sheetEntryVersion.create({ data: { entryId: entry.id, studentId, version: n, reason, dataJson: rows(`v${n}`) as never, teacherJson: teacher as never, status: "draft", score: 87.5, createdAt: new Date(Date.UTC(2026, 11, n)) } });
  return { entry, periodic: await version(1, "periodic"), submit: await version(2, "submit"), reopen: await version(3, "reopen"), grade: await version(4, "grade") };
}

const list = (entryId: string, { as = st1, student = world.studentA1.id, course = world.courseA.id } = {}) =>
  call(versionsGet, "GET", `/api/courses/${course}/entries/${entryId}/versions`, { as, params: { courseId: course, entryId }, headers: { "x-student-id": student } });
const preview = (entryId: string, versionId: string, { as = st1, student = world.studentA1.id, course = world.courseA.id } = {}) =>
  call(versionGet, "GET", `/api/courses/${course}/entries/${entryId}/versions/${versionId}`, { as, params: { courseId: course, entryId, versionId }, headers: { "x-student-id": student } });

describe("저장본 목록·미리 보기", () => {
  it("periodic·submit만 새것부터 주고, 미리 보기는 되돌린 결과를 학생 열만 준다", async () => {
    const s = await seed();
    expect(await json(await list(s.entry.id))).toEqual({
      versions: [
        { id: s.submit.id, savedAt: "2026-12-02T00:00:00.000Z", submitted: true },
        { id: s.periodic.id, savedAt: "2026-12-01T00:00:00.000Z", submitted: false },
      ],
    });
    const res = await preview(s.entry.id, s.periodic.id);
    expect(await json(res)).toEqual({ version: 5, savedAt: "2026-12-01T00:00:00.000Z", rows: [{ id: "r1", cells: { memo: "v1" } }], skipped: [], rowNotes: {}, tooManyRows: false, tooLarge: false });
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
