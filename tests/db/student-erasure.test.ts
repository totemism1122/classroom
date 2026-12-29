import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as eraseRoute from "@/app/api/admin/courses/[courseId]/students/[id]/erase/route";
import { PATCH as studentPatch } from "@/app/api/admin/courses/[courseId]/students/[id]/route";
import * as askRoute from "@/app/api/courses/[courseId]/ai/ask/route";
import { POST as attachmentPost } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { db } from "@/lib/db";
import { today } from "@/lib/time";
import type { AiClient } from "@/modules/ai/client";
import { createSession } from "@/modules/auth/session";
import { listNotifications } from "@/modules/auth/notifications";
import { deleteCourse } from "@/modules/courses/courses";
import { ERASE_TABLES } from "@/modules/courses/erasure";
import { pathForKey } from "@/modules/files/storage";
import { ORPHAN_AGE_MS, removeStaleEntryFiles } from "../../worker/src/maintenance";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { authHeaders, errorCode, json, routeCaller, SITE } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { listAppTables, resetDb, resetRuntime } from "./support/reset";
import { PNG, seedAi, seedTraces, seedWork, SHEET } from "./support/student-data";

// 학생 개인 삭제(이슈 189, ADR 0028). 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
vi.mock("@/modules/access", () => ({ isOpen: async () => true, isAssessmentSession: async () => false }));
const seam = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock("@/modules/ai/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/ai/client")>();
  return { ...actual, getAiClient: () => seam.client };
});
vi.mock("@/modules/ai/limits", () => ({ reserveAiCall: async () => ({ release: () => {} }) }));
vi.mock("@/modules/ai/state", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/modules/ai/state")>()), isAiEnabled: async () => true }));

const call = routeCaller((token) => (cookie.token = token));
let world: World;
let oldCourse: { id: string };
let filesDir: string;
let sA: string;
let sB: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-erase-db-"));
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
  await db.course.deleteMany({ where: { id: { notIn: [world.courseA.id, world.courseB.id] } } });
  await db.student.deleteMany({ where: { id: { notIn: [world.studentA1.id, world.studentA2.id, world.studentB1.id, world.inactiveA.id] } } });
  await db.student.upsert({
    where: { id: world.studentA1.id },
    update: { status: "inactive", courseId: world.courseA.id },
    create: { id: world.studentA1.id, courseId: world.courseA.id, number: 1, name: "가학생", status: "inactive", codeHash: `h-${world.studentA1.id}`, codeIssuedAt: new Date() },
  });
  oldCourse = await makeCourse({ teacher: world.teacherA });
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
});

const params = (courseId: string, id: string) => ({ courseId, id });
const path = (courseId: string, id: string) => `/api/admin/courses/${courseId}/students/${id}/erase`;
const preview = (id: string, opts: { as?: string; courseId?: string } = {}) => {
  const courseId = opts.courseId ?? world.courseA.id;
  return call(eraseRoute.GET, "GET", path(courseId, id), { as: opts.as ?? sA, params: params(courseId, id) });
};
const erase = (id: string, confirm: unknown = "1 가학생", opts: { as?: string; courseId?: string } = {}) => {
  const courseId = opts.courseId ?? world.courseA.id;
  return call(eraseRoute.POST, "POST", path(courseId, id), { as: opts.as ?? sA, params: params(courseId, id), body: { confirm } });
};

/** 대상 학생(이동 전 강좌 자료 포함)과 곁의 다른 학생 자료. */
async function seed() {
  const sid = world.studentA1.id;
  const teacherId = world.teacherA.id;
  const mine = await seedWork({ studentId: sid, courseId: world.courseA.id, teacherId, title: "지금 강좌 과제" });
  const old = await seedWork({ studentId: sid, courseId: oldCourse.id, teacherId, title: "옛 강좌 과제", mode: "portfolio" });
  await seedAi({ studentId: sid, courseId: world.courseA.id, entryId: mine.entry.id, question: "내 질문", answer: "답" });
  await seedAi({ studentId: sid, courseId: oldCourse.id, question: "옛 질문", answer: "옛 답" });
  await seedTraces({ studentId: sid, courseId: world.courseA.id, teacherId, number: 1, entryId: mine.entry.id });
  const other = await seedWork({ studentId: world.studentA2.id, courseId: world.courseA.id, teacherId, title: "옆 학생 과제" });
  await seedAi({ studentId: world.studentA2.id, courseId: world.courseA.id, question: "옆 질문", answer: "옆 답" });
  await seedTraces({ studentId: world.studentA2.id, courseId: world.courseA.id, teacherId, number: 2, entryId: other.entry.id });
  await db.aiUsageDaily.create({ data: { onDate: new Date("2094-12-01"), costUsd: "1.5", requestCount: 3 } });
  return { sid, mine, old, other };
}

/** 학생을 가리키는 행 수(스키마에서 읽은 표마다). */
async function remaining(studentId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of await listAppTables()) {
    const [{ count }] = await db.$queryRawUnsafe<{ count: bigint }[]>(`SELECT count(*) FROM "${table}" t WHERE to_jsonb(t)::text LIKE '%' || $1 || '%'`, studentId);
    if (count > 0n) out[table] = Number(count);
  }
  return out;
}

describe("스키마 대조", () => {
  it("students를 가리키는 외래 키와 student_id 열이 있는 표는 모두 삭제 목록에 있다", async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`
      SELECT cl.relname::text AS name FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_class pl ON pl.oid = c.confrelid
        WHERE c.contype = 'f' AND pl.relname = 'students' AND c.connamespace = 'public'::regnamespace
      UNION
      SELECT table_name::text FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'student_id'`;
    expect(rows.map((r) => r.name).sort()).toEqual(ERASE_TABLES.filter((t) => t !== "students").sort());
  });
});

describe("권한과 확인", () => {
  it("남의 교사·owner(남의 강좌)·학생·무세션은 거부되고 아무것도 바뀌지 않는다", async () => {
    const { sid } = await seed();
    const route = (name: string, method: "GET" | "POST", courseId: string, id: string) => ({
      name,
      handler: method === "GET" ? eraseRoute.GET : eraseRoute.POST,
      method,
      path: path(courseId, id),
      params: params(courseId, id),
      body: { confirm: "1 가학생" },
    });
    await expectOtherTeacherForbidden([route("GET", "GET", world.courseA.id, sid), route("POST", "POST", world.courseA.id, sid)], { call, session: sB, teacherId: world.teacherB.id });
    // teacherA는 owner지만 B의 강좌 학생은 지우지도 보지도 못한다
    await db.student.update({ where: { id: world.studentB1.id }, data: { status: "inactive" } });
    for (const res of [
      await preview(world.studentB1.id, { courseId: world.courseB.id }),
      await erase(world.studentB1.id, "1 다학생", { courseId: world.courseB.id }),
    ]) expect(res.status).toBe(403);
    // 내 강좌 경로에 남의 학생 id를 넣으면 404
    expect((await preview(world.studentB1.id)).status).toBe(404);
    expect((await erase(world.studentB1.id, "1 다학생")).status).toBe(404);
    const student = (await createSession({ studentId: world.studentA2.id })).token;
    expect((await erase(sid, "1 가학생", { as: student })).status).toBe(403);
    expect((await erase(sid, "1 가학생", { as: "" })).status).toBe(401);
    expect(await db.student.count({ where: { id: { in: [sid, world.studentB1.id] } } })).toBe(2);
    await db.student.update({ where: { id: world.studentB1.id }, data: { status: "active" } });
  });

  it("GET은 표별 건수와 확인 문구를 준다(활성 학생도)", async () => {
    const { sid } = await seed();
    await db.student.update({ where: { id: sid }, data: { status: "active" } });
    const res = await preview(sid);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await json(res)).toMatchObject({
      student: { id: sid, status: "active" },
      confirmText: "1 가학생",
      counts: { ai_messages: 4, ai_threads: 2, entry_attachments: 2, cell_notes: 2, sheet_entry_versions: 2, sheet_due_extensions: 2, sheet_entries: 2, notifications: 1, remember_tokens: 1, sessions: 1, students: 1, login_attempts: 3 },
    });
  });

  it("확인 문구가 다르면 400, 활성 학생은 409이고 아무것도 지우지 않는다. 이름이 없으면 번호만 입력한다", async () => {
    const { sid } = await seed();
    const before = await dbSnapshot();
    for (const confirm of ["가학생", "1", "1 나학생", "", 1]) expect((await erase(sid, confirm)).status).toBe(400);
    await db.student.update({ where: { id: sid }, data: { status: "active" } });
    const active = await erase(sid);
    expect(active.status).toBe(409);
    expect(await errorCode(active)).toBe("student_active");
    await db.student.update({ where: { id: sid }, data: { status: "inactive" } });
    expect(await dbSnapshot()).toBe(before);
    await db.student.update({ where: { id: sid }, data: { name: null } });
    expect((await erase(sid, "1")).status).toBe(200);
  });
});

describe("삭제", () => {
  it("이 학생의 행·파일만 모두 지우고, 다른 학생의 자료와 AI 사용량은 그대로다. 두 번째 요청은 404다", async () => {
    const { sid, mine, old, other } = await seed();
    const otherBefore = await remaining(world.studentA2.id);
    const usageBefore = await db.aiUsageDaily.findMany();
    const res = await erase(sid);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ studentId: sid, erasedOn: today(), counts: { students: 1, sheet_entries: 2, ai_messages: 4, login_attempts: 3 } });
    // owner 알림의 uuid를 빼면 어느 표에도 이 학생 id가 남지 않는다
    expect(await remaining(sid)).toEqual({ notifications: 1 });
    expect(await db.loginAttempt.count()).toBe(3); // 옆 학생의 키만
    for (const key of [mine.storageKey, old.storageKey]) expect(existsSync(pathForKey(key))).toBe(false);
    expect(existsSync(pathForKey(other.storageKey))).toBe(true);
    expect(await remaining(world.studentA2.id)).toEqual(otherBefore);
    expect(await db.aiUsageDaily.findMany()).toEqual(usageBefore);

    const again = await erase(sid);
    expect(again.status).toBe(404);
    expect((await preview(sid)).status).toBe(404);
  });

  it("감사 기록은 행위·시각·강좌를 남기고 학생 식별값만 지우며, student.erase에는 건수만 있다", async () => {
    const { sid, mine, old } = await seed();
    await db.auditLog.create({ data: { actorType: "teacher", actorId: world.teacherA.id, courseId: world.courseA.id, action: "sheet.due_extension", target: sid, meta: { templateId: "keep" } } });
    const before = await db.auditLog.findMany({ orderBy: { id: "asc" } });
    expect((await erase(sid)).status).toBe(200);
    const rows = await db.auditLog.findMany({ where: { action: { not: "student.erase" } }, orderBy: { id: "asc" } });
    expect(rows).toHaveLength(before.length);
    const text = JSON.stringify(rows);
    for (const id of [sid, mine.entry.id, old.entry.id]) expect(text).not.toContain(id);
    const mineRows = rows.filter((r) => r.courseId === world.courseA.id && !r.target && r.action !== "student.login");
    expect(mineRows.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.action === "sheet.due_extension")).toMatchObject({ actorId: world.teacherA.id, target: null, meta: { templateId: "keep" } });
    const erasedUpdate = rows.find((r) => r.action === "student.update" && r.actorId === world.teacherA.id && r.target === null);
    expect(erasedUpdate?.meta).toEqual({ status: "inactive" });
    expect(rows.find((r) => r.action === "student.login" && r.actorId === null)).toMatchObject({ meta: {}, courseId: world.courseA.id });
    // 옆 학생의 기록은 그대로
    expect(text).toContain(world.studentA2.id);

    const [record] = await db.auditLog.findMany({ where: { action: "student.erase" } });
    expect(record).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: world.courseA.id, target: null });
    expect(record.meta).toMatchObject({ students: 1, sheet_entries: 2 });
    for (const value of Object.values(record.meta as Record<string, unknown>)) expect(typeof value).toBe("number");
  });

  it("활성 owner에게만 uuid와 날짜뿐인 알림을 만든다", async () => {
    const { sid } = await seed();
    const retired = await makeTeacher({ role: "owner", disabledAt: new Date() });
    expect((await erase(sid)).status).toBe(200);
    const alerts = await db.notification.findMany({ where: { kind: "student_erased" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ teacherId: world.teacherA.id, courseId: null, studentId: null });
    expect(alerts[0].teacherId).not.toBe(retired.id);
    expect(alerts[0].body).toContain(sid);
    expect(alerts[0].body).toContain(today());
    for (const secret of ["가학생", "1번", world.courseA.id, world.teacherA.email]) expect(alerts[0].body).not.toContain(secret);
    await db.teacher.delete({ where: { id: retired.id } });
  });

  it("이동 뒤 옛 강좌를 지운 학생의 알림·감사 기록도 남지 않고, 지운 강좌의 알림이 다시 보이지 않는다", async () => {
    const sid = world.studentA1.id;
    const gone = await makeCourse({ teacher: world.teacherA });
    await seedTraces({ studentId: sid, courseId: gone.id, teacherId: world.teacherA.id, number: 1 });
    await deleteCourse(world.teacherA.id, gone.id);
    expect(await db.notification.findFirst({ where: { studentId: sid } })).toMatchObject({ courseId: null });
    expect((await erase(sid)).status).toBe(200);
    const page = await listNotifications(world.teacherA.id, { unreadOnly: false, cursor: null, limit: 50 });
    expect(page.items.map((n) => n.kind)).toEqual(["student_erased"]);
    expect(JSON.stringify(await db.auditLog.findMany({ where: { courseId: gone.id } }))).not.toContain(sid);
  });

  it("교재 파일(공유 blob)은 지우지 않는다", async () => {
    const { sid } = await seed();
    const blob = await db.fileBlob.create({ data: { storageKey: "ab/00000000-0000-4000-8000-000000000001", originalName: "m.pdf", mime: "application/pdf", size: 1, sha256: "c".repeat(64), createdByTeacherId: world.teacherA.id } });
    expect((await erase(sid)).status).toBe(200);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(1);
  });

  it("읽기 전용 학년도에서도 지운다", async () => {
    const { sid } = await seed();
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    const res = await erase(sid);
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: false } });
    expect(res.status).toBe(200);
  });
});

describe("중간 실패", () => {
  it("담당 교사 밖의 엔트리가 남으면 학생 삭제가 외래 키에 막혀 전체가 되돌아가고 파일도 남는다", async () => {
    const { sid, mine } = await seed();
    await seedWork({ studentId: sid, courseId: world.courseB.id, teacherId: world.teacherB.id });
    const before = await dbSnapshot();
    expect((await erase(sid)).status).toBe(409);
    expect(await dbSnapshot()).toBe(before);
    expect(existsSync(pathForKey(mine.storageKey))).toBe(true);
  });

  it("다른 교사 강좌에 연장만 남은 학생의 삭제는 409이고 그 행이 남는다", async () => {
    const { sid } = await seed();
    const template = await db.sheetTemplate.create({ data: { courseId: world.courseB.id, title: "남의 과제", mode: "assessment", schemaJson: SHEET as object } });
    await db.sheetDueExtension.create({ data: { templateId: template.id, studentId: sid, untilAt: new Date("2094-12-31T00:00:00Z") } });
    const before = await dbSnapshot();
    expect((await erase(sid)).status).toBe(409);
    expect(await dbSnapshot()).toBe(before);
  });

  it("다른 교사가 받는 알림이 이 학생을 가리키면 학생을 지우기 전 잔여 확인에서 되돌린다", async () => {
    const { sid } = await seed();
    await db.notification.create({ data: { teacherId: world.teacherB.id, courseId: world.courseB.id, studentId: sid, kind: "duplicate_session", body: "x" } });
    const before = await dbSnapshot();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await erase(sid)).status).toBe(500);
    error.mockRestore();
    expect(await dbSnapshot()).toBe(before);
  });

  it.skipIf(process.platform === "win32")("파일 삭제가 실패해도 삭제는 끝나고, 남은 파일은 worker의 고아 정리가 지운다", async () => {
    const { sid, mine } = await seed();
    const dir = dirname(pathForKey(mine.storageKey));
    chmodSync(dir, 0o500);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await erase(sid)).status).toBe(200);
      expect(error).toHaveBeenCalled();
      expect(existsSync(pathForKey(mine.storageKey))).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
      error.mockRestore();
    }
    await removeStaleEntryFiles(new Date(Date.now() + ORPHAN_AGE_MS + 60_000));
    expect(existsSync(pathForKey(mine.storageKey))).toBe(false);
  });
});

describe("진행 중인 요청과의 경합", () => {
  /** 비활성화 직전에 시작한 학생 요청을 흉내 낸다: 세션을 쥔 채 활성 상태로 요청을 시작하게 한다. */
  async function activeStudentSession() {
    const sid = world.studentA1.id;
    await db.student.update({ where: { id: sid }, data: { status: "active" } });
    return (await createSession({ studentId: sid })).token;
  }
  const deactivate = () => call(studentPatch, "PATCH", `/api/admin/courses/${world.courseA.id}/students/${world.studentA1.id}`, { as: sA, params: params(world.courseA.id, world.studentA1.id), body: { status: "inactive" } });
  const eraseNow = async () => {
    expect((await deactivate()).status).toBe(200);
    expect((await erase(world.studentA1.id)).status).toBe(200);
  };

  it("AI 답변 중 삭제: 질문·답은 남지 않고 비용만 일일 사용량에 더해진다", async () => {
    const token = await activeStudentSession();
    const unit = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1", section: "1-1", title: "단원", sort: 1 } });
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "x", published: true } });
    seam.client = {
      async *stream() {
        yield { type: "text", text: "부분" };
        await eraseNow();
        yield { type: "usage", usage: { inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0 } };
        yield { type: "end" };
      },
    } satisfies AiClient;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(askRoute.POST, "POST", `/api/courses/${world.courseA.id}/ai/ask`, { as: token, params: { courseId: world.courseA.id }, body: { message: "질문", problemId: problem.id } });
    const body = await res.text();
    error.mockRestore();
    expect(body).toContain("record_failed");
    expect(await db.aiMessage.count()).toBe(0);
    expect(await db.aiThread.count()).toBe(0);
    const [usage] = await db.aiUsageDaily.findMany();
    expect(Number(usage.costUsd)).toBeGreaterThan(0);
  });

  it("사진 업로드 중 삭제: 업로드는 거부되고 확정한 파일이 남지 않는다", async () => {
    const token = await activeStudentSession();
    const work = await seedWork({ studentId: world.studentA1.id, courseId: world.courseA.id, teacherId: world.teacherA.id, status: "draft" });
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent) return controller.close();
        sent = true;
        await eraseNow();
        controller.enqueue(PNG);
      },
    }, { highWaterMark: 0 }); // 라우트가 본문을 읽기 시작한 뒤에 삭제한다
    cookie.token = token;
    const req = new Request(`${SITE}/api/courses/${world.courseA.id}/entries/${work.entry.id}/attachments?column=photo&row=r2&name=a.png`, {
      method: "POST",
      headers: authHeaders({ session: token, contentType: "application/octet-stream", headers: { "x-student-id": world.studentA1.id } }),
      body,
      duplex: "half",
    } as RequestInit);
    const res = await attachmentPost(req, { params: Promise.resolve({ courseId: world.courseA.id, entryId: work.entry.id }) });
    expect(res.status).toBe(403);
    expect(await db.entryAttachment.count()).toBe(0);
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(filesDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    expect(files).toEqual([]);
  });

  it("삭제 뒤에 도착한 저장·첫 저장은 아무 행도 만들지 않는다", async () => {
    const token = await activeStudentSession();
    const sid = world.studentA1.id;
    const work = await seedWork({ studentId: sid, courseId: world.courseA.id, teacherId: world.teacherA.id, status: "draft" });
    const fresh = await db.sheetTemplate.create({ data: { courseId: world.courseA.id, title: "새 과제", mode: "assessment", schemaJson: SHEET as object, published: true } });
    await eraseNow();
    const headers = { "x-student-id": sid, "if-match": '"1"' };
    const cells = { cells: [{ rowId: "r1", key: "memo", value: "늦은 저장" }] };
    const patch = await call(entryPatch, "PATCH", "/x", { as: token, params: { courseId: world.courseA.id, entryId: work.entry.id }, body: cells, headers });
    const first = await call(firstSavePost, "POST", "/x", { as: token, params: { courseId: world.courseA.id, templateId: fresh.id }, body: cells, headers });
    expect([patch.status, first.status].every((s) => s >= 400 && s < 500)).toBe(true);
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("저장 트랜잭션과 겹치면(교착) 409로 답하고 아무것도 지우지 않으며, 다시 누르면 지워진다", async () => {
    const { sid, mine } = await seed();
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    // 저장 중인 요청: 엔트리를 잠근 채, 삭제가 학생 행을 잠근 뒤에 학생을 가리키는 행을 더하려 한다.
    const save = db
      .$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM sheet_entries WHERE id = ${mine.entry.id}::uuid FOR UPDATE`;
        locked();
        for (let i = 0; i < 100; i++) {
          const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock'`;
          if (waiting > 0n) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await tx.sheetEntryVersion.create({ data: { entryId: mine.entry.id, studentId: sid, version: 9, dataJson: {}, teacherJson: {}, status: "draft", reason: "periodic" } });
      })
      .then(() => "saved", () => "aborted");
    await holding;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await erase(sid);
    const saved = await save;
    error.mockRestore();
    // PostgreSQL이 어느 쪽을 희생시키든 삭제는 전부 되거나 전부 안 된다.
    if (res.status === 200) {
      expect(saved).toBe("aborted");
    } else {
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("conflict");
      expect(await db.student.count({ where: { id: sid } })).toBe(1);
      expect(existsSync(pathForKey(mine.storageKey))).toBe(true);
      expect((await erase(sid)).status).toBe(200);
    }
    expect(await remaining(sid)).toEqual({ notifications: expect.any(Number) });
  });

  it("다시 활성화하는 요청이 먼저 커밋되면 409다", async () => {
    const { sid } = await seed();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const activating = db.$transaction(async (tx) => {
      await tx.student.update({ where: { id: sid }, data: { status: "active" } });
      locked();
      await gate;
    });
    await holding;
    const pending = erase(sid);
    await new Promise((r) => setTimeout(r, 300));
    release();
    await activating;
    const res = await pending;
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("student_active");
  });

  it("남의 학생을 새로 만들어 섞어도(번호·이름 같음) 지운 학생만 사라진다", async () => {
    const { sid } = await seed();
    const twin = await makeStudent({ course: world.courseB, number: 9, name: "가학생", status: "inactive" });
    await seedTraces({ studentId: twin.id, courseId: world.courseB.id, teacherId: world.teacherB.id, number: 9 });
    const before = await remaining(twin.id);
    expect((await erase(sid)).status).toBe(200);
    expect(await remaining(twin.id)).toEqual(before);
    await db.notification.deleteMany({ where: { studentId: twin.id } });
    await db.session.deleteMany({ where: { studentId: twin.id } });
    await db.rememberToken.deleteMany({ where: { studentId: twin.id } });
    await db.student.delete({ where: { id: twin.id } });
  });
});
