import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminAttachmentGet } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
import { POST as gradePost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/grade/route";
import { DELETE as noteDelete, PATCH as notePatch } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/notes/[noteId]/route";
import { POST as notesPost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/notes/route";
import { POST as reopenPost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/reopen/route";
import { GET as entryGet, PATCH as entryPatch } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/route";
import { GET as listGet, POST as createPost } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/entries/route";
import { PATCH as studentPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { pathForKey, newEntryStorageKey } from "@/modules/files/storage";
import { PERIODIC_SNAPSHOT_KEEP, saveEntryChanges, type MyEntry } from "@/modules/sheets/entries";
import type { EntryListItem, TeacherEntry } from "@/modules/sheets/teacher-entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 교사 열람·채점(이슈 111, ADR 0022 2·3·5절 '이슈 111' 판단): 엔트리 목록·만들기·교사 보기·teacherOnly·점수 쓰기·채점 완료·셀 메모.
// 라우트 핸들러를 실제 DB로 부른다. 교사 쓰기 라우트는 isOpen을 부르지 않는다(access.calls가 비어 있어야 한다).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("@/modules/access", () => ({
  isOpen: async (...args: unknown[]) => {
    access.calls.push(args);
    return true;
  },
}));

const rawCall = routeCaller((token) => (cookie.token = token));
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

let world: World;
let courseRO: { id: string };
let studentRO: { id: string };
let courseMoved: { id: string };
let filesDir: string;
let sA: string; // 교사 A(owner)
let sB: string; // 교사 B
let st1: string;
let studentMoved: { id: string; number: number };

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-grading-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
  studentRO = await makeStudent({ course: courseRO, number: 1 });
  courseMoved = await makeCourse({ teacher: world.teacherA, classNo: 9 });
  studentMoved = await makeStudent({ course: courseMoved, number: 50 }); // 같은 교사의 다른 강좌 학생
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  access.calls = [];
  await resetRuntime();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  studentOf.clear();
  studentOf.set(st1, world.studentA1.id);
});

const FIXED: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "소견", type: "text" },
    { key: "photo", label: "사진", type: "image" },
    { key: "ref", label: "문항", type: "problem_ref" },
    { key: "opinion", label: "교사 의견", type: "long_text", teacherOnly: true },
    { key: "pt", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
    { key: "old", label: "옛 열", type: "text", hidden: true },
  ],
};
const GROW: TemplateSchema = { ...FIXED, rowMode: "growable", rowCount: undefined };
const PORTFOLIO: TemplateSchema = { ...GROW, mode: "portfolio" };
const OBSERVATION: TemplateSchema = { ...FIXED, columns: [{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }] };

const seedTemplate = (courseId: string, schema: TemplateSchema = FIXED, over: { published?: boolean; archivedAt?: Date | null } = {}) =>
  db.sheetTemplate.create({ data: { courseId, title: "표", mode: schema.mode, schemaJson: schema as never, version: schema.version, published: over.published ?? true, archivedAt: over.archivedAt ?? null } });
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
const base = (courseId = cid()) => `/api/admin/courses/${courseId}`;
const list = (as: string | undefined, templateId: string, courseId = cid()) => call(listGet, "GET", `${base(courseId)}/templates/${templateId}/entries`, { as, params: { courseId, templateId } });
const create = (as: string | undefined, templateId: string, studentId: unknown, courseId = cid()) =>
  call(createPost, "POST", `${base(courseId)}/templates/${templateId}/entries`, { as, params: { courseId, templateId }, body: { studentId } });
const view = (as: string | undefined, entryId: string, courseId = cid()) => call(entryGet, "GET", `${base(courseId)}/entries/${entryId}`, { as, params: { courseId, entryId } });
const write = (as: string | undefined, entryId: string, body: unknown, ifMatch: string | null = null, courseId = cid()) =>
  call(entryPatch, "PATCH", `${base(courseId)}/entries/${entryId}`, { as, params: { courseId, entryId }, body, headers: ifMatch === null ? undefined : { "if-match": ifMatch } });
const grade = (as: string | undefined, entryId: string, ifMatch: string | null = null, courseId = cid()) =>
  call(gradePost, "POST", `${base(courseId)}/entries/${entryId}/grade`, { as, params: { courseId, entryId }, empty: true, headers: ifMatch === null ? undefined : { "if-match": ifMatch } });
const reopen = (as: string | undefined, entryId: string, courseId = cid(), ifMatch: string | null = null) =>
  call(reopenPost, "POST", `${base(courseId)}/entries/${entryId}/reopen`, { as, params: { courseId, entryId }, empty: true, headers: ifMatch === null ? undefined : { "if-match": ifMatch } });
const note = (as: string | undefined, entryId: string, body: unknown, courseId = cid()) => call(notesPost, "POST", `${base(courseId)}/entries/${entryId}/notes`, { as, params: { courseId, entryId }, body });
const editNote = (as: string | undefined, entryId: string, noteId: string, body: unknown, courseId = cid()) =>
  call(notePatch, "PATCH", `${base(courseId)}/entries/${entryId}/notes/${noteId}`, { as, params: { courseId, entryId, noteId }, body });
const dropNote = (as: string | undefined, entryId: string, noteId: string, courseId = cid()) =>
  call(noteDelete, "DELETE", `${base(courseId)}/entries/${entryId}/notes/${noteId}`, { as, params: { courseId, entryId, noteId } });
const mine = (as: string, courseId = cid()) => call(mineGet, "GET", `/api/courses/${courseId}/entries/mine`, { as, params: { courseId } });
const studentWrite = (as: string, entryId: string, body: unknown, ifMatch: string) =>
  call(studentPatch, "PATCH", `/api/courses/${cid()}/entries/${entryId}`, { as, params: { courseId: cid(), entryId }, body, headers: { "if-match": ifMatch } });

const entryOf = async (res: Response) => (await json<{ entry: TeacherEntry }>(res)).entry;
const cell = (rowId: string, key: string, value: unknown) => ({ rowId, key, value });
const row = (id: string) => db.sheetEntry.findUniqueOrThrow({ where: { id } });

describe("엔트리 목록 (GET templates/:templateId/entries)", () => {
  it("현재 명단(활성)을 번호 순으로, 엔트리가 없으면 미작성. 상태 문구와 점수·시각을 싣고 비활성·남의 강좌 학생은 섞이지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e1 = await seedEntry(t.id, world.studentA1.id, { status: "submitted", score: 7.5 });
    const other = await seedTemplate(world.courseB.id);
    await seedEntry(other.id, world.studentB1.id);
    const res = await list(sA, t.id);
    expect(res.status).toBe(200);
    const body = await json<{ template: { id: string; observation: boolean; readOnly: boolean }; entries: EntryListItem[] }>(res);
    expect(body.template).toMatchObject({ id: t.id, observation: false, readOnly: false });
    expect(body.entries.map((e) => [e.number, e.label, e.entryId !== null])).toEqual([
      [1, "제출", true],
      [2, "미작성", false],
    ]);
    expect(body.entries[0]).toMatchObject({ entryId: e1.id, status: "submitted", score: 7.5, version: 1, movedAway: false, inactive: false });
    expect(body.entries[1]).toMatchObject({ entryId: null, status: "empty", version: 0, score: null });
    expect(JSON.stringify(body)).not.toContain(world.studentB1.id);
    expect(JSON.stringify(body)).not.toContain(world.inactiveA.id); // 비활성 학생은 엔트리가 없으면 목록에 없다
  });

  it("상태 문구: assessment 미제출(임시저장)·채점 완료, portfolio 작성 중, 관찰기록 표 기록 없음·기록 중·기록 완료", async () => {
    const a = await seedTemplate(cid());
    await seedEntry(a.id, world.studentA1.id, { status: "draft" });
    await seedEntry(a.id, world.studentA2.id, { status: "graded" });
    const p = await seedTemplate(cid(), PORTFOLIO);
    await seedEntry(p.id, world.studentA1.id, { status: "draft" });
    const o = await seedTemplate(cid(), OBSERVATION);
    await seedEntry(o.id, world.studentA1.id, { status: "draft", data: {} });
    await seedEntry(o.id, world.studentA2.id, { status: "graded", data: {} });
    const labels = async (id: string) => (await json<{ entries: EntryListItem[] }>(await list(sA, id))).entries.map((e) => e.label);
    expect(await labels(a.id)).toEqual(["미제출(임시저장)", "채점 완료"]);
    expect(await labels(p.id)).toEqual(["작성 중", "미작성"]);
    expect(await labels(o.id)).toEqual(["기록 중", "기록 완료"]);
    const none = await seedTemplate(cid(), OBSERVATION);
    expect(await labels(none.id)).toEqual(["기록 없음", "기록 없음"]);
  });

  it("결정 B: 다른 강좌로 이동한 학생의 엔트리는 엔트리 기준으로 옛 강좌 목록에 '다른 강좌로 이동'으로 나오고, 비활성 학생의 엔트리는 '비활성'으로 나온다", async () => {
    const t = await seedTemplate(cid());
    const mover = await makeStudent({ course: world.courseA, number: 20, name: "이동생" });
    await seedEntry(t.id, mover.id, { status: "submitted" });
    await seedEntry(t.id, world.inactiveA.id, { status: "draft" });
    await db.student.update({ where: { id: mover.id }, data: { courseId: courseMoved.id, number: 77 } });
    const { entries } = await json<{ entries: EntryListItem[] }>(await list(sA, t.id));
    expect(entries.map((e) => [e.studentId, e.movedAway, e.inactive])).toEqual([
      [world.studentA1.id, false, false],
      [world.studentA2.id, false, false],
      [world.inactiveA.id, false, true],
      [mover.id, true, false],
    ]);
    expect(entries.find((e) => e.studentId === mover.id)).toMatchObject({ number: 77, name: "이동생", label: "제출" });
    // 이동한 학생의 옛 엔트리는 새 강좌 목록(다른 템플릿)에는 나오지 않는다
    const newTemplate = await seedTemplate(courseMoved.id);
    expect((await json<{ entries: EntryListItem[] }>(await list(sA, newTemplate.id, courseMoved.id))).entries.every((e) => e.entryId === null)).toBe(true);
  });

  it("다른 강좌의 템플릿 id는 404, 형식 오류도 404, 무세션 401, 학생 403", async () => {
    const mine1 = await seedTemplate(cid());
    const theirs = await seedTemplate(world.courseB.id);
    expect((await list(sA, theirs.id)).status).toBe(404);
    expect((await list(sA, "not-a-uuid")).status).toBe(404);
    expect((await list(undefined, mine1.id)).status).toBe(401);
    expect((await list(st1, mine1.id)).status).toBe(403);
  });
});

describe("엔트리 만들기 (POST templates/:templateId/entries)", () => {
  it("엔트리가 없는 학생에게 empty 행(version 1)을 만든다. 같은 요청이 또 오면 409 entry_exists와 current", async () => {
    const t = await seedTemplate(cid());
    const res = await create(sA, t.id, world.studentA1.id);
    expect(res.status).toBe(201);
    expect(res.headers.get("etag")).toBe('"1"');
    const entry = await entryOf(res);
    expect(entry).toMatchObject({ status: "empty", version: 1, label: "미작성", score: null, data: { rows: [] } });
    expect(entry.student).toMatchObject({ id: world.studentA1.id, number: 1 });
    expect(await row(entry.id)).toMatchObject({ status: "empty", lastSavedAt: null, dataJson: {}, teacherJson: {} });
    const again = await create(sA, t.id, world.studentA1.id);
    expect(again.status).toBe(409);
    const conflict = await json<{ error: { code: string }; current: TeacherEntry }>(again);
    expect(conflict.error.code).toBe("entry_exists");
    expect(conflict.current.id).toBe(entry.id);
    expect(await db.sheetEntry.count({ where: { templateId: t.id } })).toBe(1);
  });

  it("다른 강좌 학생·비활성 학생·없는 학생·다른 교사의 학생은 404이고 엔트리가 만들어지지 않는다", async () => {
    const t = await seedTemplate(cid());
    const theirs = await seedTemplate(world.courseB.id);
    const before = await dbSnapshot();
    for (const studentId of [world.studentB1.id, studentMoved.id, world.inactiveA.id, crypto.randomUUID()]) {
      const res = await create(sA, t.id, studentId);
      expect(res.status, studentId).toBe(404);
      expect((await json<{ error: { message: string } }>(res)).error.message).toBe("학생을 찾을 수 없습니다.");
    }
    expect((await create(sA, t.id, "not-a-uuid")).status).toBe(400);
    expect((await create(sA, crypto.randomUUID(), world.studentA1.id)).status).toBe(404);
    expect((await create(sA, theirs.id, world.studentA1.id)).status).toBe(404); // 다른 강좌의 템플릿
    expect(await dbSnapshot()).toBe(before);
  });

  it("읽기 전용 학년도는 409, 학생·무세션은 거부", async () => {
    const t = await seedTemplate(courseRO.id);
    const res = await create(sA, t.id, studentRO.id, courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    const open = await seedTemplate(cid());
    expect((await create(st1, open.id, world.studentA1.id)).status).toBe(403);
    expect((await create(undefined, open.id, world.studentA1.id)).status).toBe(401);
    expect(await db.sheetEntry.count()).toBe(0);
  });
});

describe("교사 보기 (GET entries/:entryId)", () => {
  it("학생 열(숨기지 않은 열)·teacherOnly 값·점수·모든 메모를 싣고, 학생이 지운 가변 행의 교사 값·메모는 removedRows로 알린다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, {
      data: { rows: [{ id: "g1", cells: { memo: "내용", old: "숨김" } }] },
      teacher: { cells: { g1: { opinion: "잘함", pt: 8 }, gone: { opinion: "지운 행의 의견" } } },
      score: 9.25,
    });
    await db.cellNote.createMany({
      data: [
        { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "g1", columnKey: "memo", body: "채점 전 메모" },
        { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "gone", columnKey: "memo", body: "지운 행 메모" },
        { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "g1", columnKey: "old", body: "숨긴 열 메모" },
      ],
    });
    const res = await view(sA, e.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"1"');
    const { template, entry } = await json<{ template: { id: string; mode: string; readOnly: boolean }; entry: TeacherEntry }>(res);
    expect(template).toMatchObject({ id: t.id, mode: "assessment", readOnly: false });
    expect(entry.data.rows).toEqual([{ id: "g1", cells: { memo: "내용" } }]);
    expect(entry.teacher.cells).toEqual({ g1: { opinion: "잘함", pt: 8 }, gone: { opinion: "지운 행의 의견" } });
    expect(entry.score).toBe(9.25);
    expect(entry.notes.map((n) => n.body).sort()).toEqual(["지운 행 메모", "채점 전 메모"]);
    expect(entry.removedRows).toEqual(["gone"]);
    expect(access.calls).toEqual([]);
  });

  it("problem_ref: 교사는 비공개 문항의 요약도 보고, 삭제된 문항은 저장된 요약과 deleted로 본다", async () => {
    const unit = await db.unit.create({ data: { courseId: cid(), chapter: "1", section: "1-1", title: "다항식", sort: 1 } });
    const open = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", sort: 1, published: true, bodyMd: "공개 본문", answerMd: "a", solutionMd: "s" } });
    const hidden = await db.problem.create({ data: { unitId: unit.id, difficulty: "mid", sort: 2, published: false, bodyMd: "비공개 본문", answerMd: "a", solutionMd: "s" } });
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, {
      data: { rows: [{ id: "r1", cells: { ref: { id: open.id, summary: "옛 요약" } } }, { id: "r2", cells: { ref: { id: hidden.id, summary: "저장 요약" } } }] },
    });
    const first = (await entryOf(await view(sA, e.id))).data.rows;
    expect(first[0].cells.ref).toMatchObject({ id: open.id, state: "open" });
    expect((first[0].cells.ref as { summary: string }).summary).toContain("공개 본문");
    expect(first[1].cells.ref).toMatchObject({ id: hidden.id, state: "hidden" });
    expect((first[1].cells.ref as { summary: string }).summary).toContain("비공개 본문");
    await db.problem.delete({ where: { id: open.id } });
    expect((await entryOf(await view(sA, e.id))).data.rows[0].cells.ref).toEqual({ id: open.id, state: "deleted", summary: "옛 요약" });
  });

  it("사진: 셀이 가리키는 사진과, 제출본에만 남은 사진(결정 Q)을 preserved로 싣고 교사 읽기 경로가 둘 다 내준다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "x" } }] } });
    const attach = async (rowId: string) => {
      const storageKey = newEntryStorageKey();
      mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
      writeFileSync(pathForKey(storageKey), readFileSync(join(import.meta.dirname, "..", "fixtures", "files", "sample.png")));
      return db.entryAttachment.create({ data: { entryId: e.id, studentId: world.studentA1.id, columnKey: "photo", rowId, storageKey, originalName: `${rowId}.png`, mime: "image/png", size: 4, sha256: "b".repeat(64) } });
    };
    const inCell = await attach("r1");
    const kept = await attach("r2"); // 제출본에만 남음
    await attach("r2"); // 어디에도 없는 고아 업로드
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "x", photo: [inCell.id] } }] } } });
    await db.sheetEntryVersion.create({
      data: { entryId: e.id, studentId: world.studentA1.id, version: 9, dataJson: { rows: [{ id: "r2", cells: { photo: [kept.id] } }] }, teacherJson: {}, status: "submitted", reason: "submit", submittedAt: new Date() },
    });
    const entry = await entryOf(await view(sA, e.id));
    expect(entry.attachments.map((a) => [a.id, a.rowId, a.preserved]).sort()).toEqual(
      [[inCell.id, "r1", false], [kept.id, "r2", true]].sort(),
    );
    for (const id of [inCell.id, kept.id]) {
      const res = await call(adminAttachmentGet, "GET", `${base()}/entries/${e.id}/attachments/${id}`, { as: sA, params: { courseId: cid(), entryId: e.id, attachmentId: id } });
      expect(res.status).toBe(200);
    }
  });

  it("읽기 전용 학년도에서도 읽는다", async () => {
    const t = await seedTemplate(courseRO.id);
    const e = await seedEntry(t.id, studentRO.id);
    expect((await view(sA, e.id, courseRO.id)).status).toBe(200);
    expect((await list(sA, t.id, courseRO.id)).status).toBe(200);
  });
});

describe("교사 쓰기 (PATCH entries/:entryId)", () => {
  it("teacherOnly 셀·점수를 쓰면 version이 1 오르고 teacher_json·score만 바뀐다. 상태는 그대로(점수를 써도 graded가 되지 않는다), 스냅숏은 남지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const before = await row(e.id);
    const res = await write(sA, e.id, { cells: [cell("r1", "opinion", "잘 썼다"), cell("r1", "pt", 8)], score: 17.5 }, '"1"');
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    const entry = await entryOf(res);
    expect(entry).toMatchObject({ version: 2, status: "submitted", score: 17.5 });
    expect(entry.teacher.cells).toEqual({ r1: { opinion: "잘 썼다", pt: 8 } });
    const saved = await row(e.id);
    expect(saved).toMatchObject({ version: 2, status: "submitted", dataJson: before.dataJson, gradedAt: null });
    expect(Number(saved.score)).toBe(17.5);
    expect(saved.teacherJson).toEqual({ cells: { r1: { opinion: "잘 썼다", pt: 8 } } });
    expect(await db.sheetEntryVersion.count({ where: { entryId: e.id } })).toBe(0);
    expect(await db.auditLog.count()).toBe(0);
    expect(access.calls).toEqual([]);

    // 값을 지우면 행이 비고, 점수는 null로 지울 수 있다
    const cleared = await entryOf(await write(sA, e.id, { cells: [cell("r1", "opinion", null), cell("r1", "pt", null)], score: null }, '"2"'));
    expect(cleared).toMatchObject({ version: 3, score: null });
    expect(cleared.teacher.cells).toEqual({});
  });

  it("같은 값을 다시 보내면 쓰지 않고 version도 그대로다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { teacher: { cells: { r1: { opinion: "그대로" } } }, score: 5 });
    const before = await dbSnapshot();
    const res = await write(sA, e.id, { cells: [cell("r1", "opinion", "그대로")], score: 5 }, '"1"');
    expect(res.status).toBe(200);
    expect((await entryOf(res)).version).toBe(1);
    expect(await dbSnapshot()).toBe(before);
  });

  it("절대 규칙 4: 학생 열을 쓰면 403 student_column이고 학생 입력·교사 값은 그대로다. 형식 오류가 있으면 400이 먼저다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const before = await dbSnapshot();
    const res = await write(sA, e.id, { cells: [cell("r1", "opinion", "의견"), cell("r1", "memo", "교사가 고침")] }, '"1"');
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("student_column");
    expect(await dbSnapshot()).toBe(before); // 같은 요청의 teacherOnly 셀도 반영되지 않는다
    expect((await write(sA, e.id, { cells: [cell("r1", "memo", "x"), cell("r1", "pt", "숫자 아님")] }, '"1"')).status).toBe(400);
    expect((await write(sA, e.id, { cells: [cell("r1", "photo", [])] }, '"1"')).status).toBe(403);
    expect((await write(sA, e.id, { cells: [cell("r1", "ref", null)] }, '"1"')).status).toBe(403);
    expect(await dbSnapshot()).toBe(before);
  });

  it("형식 오류 400: 모르는·숨긴 열, 범위 밖 값, 고정 행 밖의 행, 가변 행에 없는 행, rows 필드, 빈 본문, 점수 범위", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const g = await seedTemplate(cid(), GROW);
    const ge = await seedEntry(g.id, world.studentA2.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    for (const body of [
      { cells: [cell("r1", "nope", "x")] },
      { cells: [cell("r1", "old", "x")] },
      { cells: [cell("r1", "pt", 11)] },
      { cells: [cell("r3", "opinion", "x")] },
      { cells: [], rows: { add: [{ id: "r9" }] } },
      {},
      { cells: [] },
      { score: -1 },
      { score: 100000 },
      { score: 1.005 },
      { score: "9" },
    ]) {
      const res = await write(sA, e.id, body, '"1"');
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await write(sA, ge.id, { cells: [cell("nope", "opinion", "x")] }, '"1"')).status).toBe(400); // 가변 행: 엔트리에 없는 행
    expect((await write(sA, ge.id, { cells: [cell("__proto__", "opinion", "x")] }, '"1"')).status).toBe(400);
    expect((await write(sA, ge.id, { cells: [cell("g1", "opinion", "x")] }, '"1"')).status).toBe(200);
    expect((await write(sA, e.id, { score: 99999.99 }, '"1"')).status).toBe(200);
  });

  it("If-Match 필수(400 if_match_required), 버전이 다르면 409 version_conflict와 current(교사 보기)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const missing = await write(sA, e.id, { score: 1 });
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("if_match_required");
    const stale = await write(sA, e.id, { score: 1 }, '"7"');
    expect(stale.status).toBe(409);
    const conflict = await json<{ error: { code: string }; current: TeacherEntry }>(stale);
    expect(conflict.error.code).toBe("version_conflict");
    expect(conflict.current).toMatchObject({ id: e.id, version: 1 });
    expect((await row(e.id)).score).toBeNull();
  });

  it("교사 쓰기 뒤 학생의 자동 저장은 409를 한 번 받고(current.teacher는 {}, 점수 없음), current 위에 다시 보내면 학생 입력이 반영된다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    expect((await write(sA, e.id, { cells: [cell("r1", "opinion", "비밀 의견")], score: 33.25 }, '"1"')).status).toBe(200);
    // 응답의 ISO 시각(…:33.250Z)이 점수 33.25와 겹치는 경우를 늘 만든다: 글자 검색이 아니라 값으로 봐야 한다(#178).
    await db.sheetEntry.update({ where: { id: e.id }, data: { lastSavedAt: new Date("2027-03-10T01:00:33.250Z") } });
    const stale = await studentWrite(st1, e.id, { cells: [cell("r1", "memo", "학생 수정")] }, '"1"');
    expect(stale.status).toBe(409);
    const body = await json<{ current: { version: number; teacher: unknown } }>(stale);
    expect(body.current.version).toBe(2);
    expect(body.current.teacher).toEqual({});
    expect(JSON.stringify(body)).not.toContain("비밀 의견");
    expect(body.current).not.toHaveProperty("score");
    // 점수는 어느 필드에도 값으로 실리지 않는다(Decimal은 문자열 "33.25"로도 나갈 수 있다).
    const leaves = (value: unknown): unknown[] => (value !== null && typeof value === "object" ? Object.values(value).flatMap(leaves) : [value]);
    expect(leaves(body).filter((v) => v === 33.25 || v === "33.25")).toEqual([]);
    const ok = await studentWrite(st1, e.id, { cells: [cell("r1", "memo", "학생 수정")] }, '"2"');
    expect(ok.status).toBe(200);
    const saved = await row(e.id);
    expect(saved.teacherJson).toEqual({ cells: { r1: { opinion: "비밀 의견" } } }); // 학생 쓰기가 교사 값을 덮지 않는다
    expect(Number(saved.score)).toBe(33.25);
  });

  it("교사가 쓴 뒤 학생이 먼저 저장하면 교사의 쓰기가 409를 받고 current의 version으로 그대로 다시 보낼 수 있다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    expect((await studentWrite(st1, e.id, { cells: [cell("r1", "memo", "학생이 먼저")] }, '"1"')).status).toBe(200);
    const stale = await write(sA, e.id, { cells: [cell("r1", "opinion", "의견")] }, '"1"');
    expect(stale.status).toBe(409);
    const { current } = await json<{ current: TeacherEntry }>(stale);
    expect(current.data.rows[0].cells.memo).toBe("학생이 먼저");
    expect((await write(sA, e.id, { cells: [cell("r1", "opinion", "의견")] }, `"${current.version}"`)).status).toBe(200);
  });

  it("학생 응답에는 teacherOnly 값·점수가 어떤 상태에서도 없다(결정 L·M)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    await write(sA, e.id, { cells: [cell("r1", "opinion", "TEACHER-SECRET")], score: 91.5 }, '"1"');
    expect((await grade(sA, e.id)).status).toBe(200);
    const text = JSON.stringify(await json(await mine(st1)));
    expect(text).not.toMatch(/TEACHER-SECRET|91\.5|"score"|교사 의견/);
    const { entries } = JSON.parse(text) as { entries: MyEntry[] };
    expect(entries[0].entry.teacher).toEqual({});
    expect(entries[0].template.columns.map((c) => c.key)).toEqual(["memo", "photo", "ref"]);
  });

  it("empty 엔트리: 일반 표는 empty로 남고(점수를 써도 graded 아님), 관찰기록 표는 draft가 되며 last_saved_at이 채워진다(결정 H)", async () => {
    const t = await seedTemplate(cid());
    const e = await entryOf(await create(sA, t.id, world.studentA1.id));
    const written = await entryOf(await write(sA, e.id, { cells: [cell("r1", "opinion", "의견")], score: 3 }, '"1"'));
    expect(written).toMatchObject({ status: "empty", version: 2 });
    expect(await row(e.id)).toMatchObject({ status: "empty", lastSavedAt: null });

    const o = await seedTemplate(cid(), OBSERVATION);
    const oe = await entryOf(await create(sA, o.id, world.studentA1.id));
    const after = await entryOf(await write(sA, oe.id, { cells: [cell("r1", "obs", "관찰함")] }, '"1"'));
    expect(after).toMatchObject({ status: "draft", label: "기록 중", version: 2 });
    expect((await row(oe.id)).lastSavedAt).not.toBeNull();
  });

  it("읽기 전용 학년도는 409 read_only(아무것도 쓰지 않는다)", async () => {
    const t = await seedTemplate(courseRO.id);
    const e = await seedEntry(t.id, studentRO.id);
    const before = await dbSnapshot();
    const res = await write(sA, e.id, { cells: [cell("r1", "opinion", "x")] }, '"1"', courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    expect(await dbSnapshot()).toBe(before);
  });

  it("teacher_json이 256KiB를 넘으면 413 entry_too_large", async () => {
    const wide: TemplateSchema = { ...FIXED, rowCount: 200, columns: ["a", "b", "c"].map((k) => ({ key: k, label: k, type: "text" as const, teacherOnly: true })).concat([{ key: "memo", label: "소견", type: "text" as never } as never]) };
    const t = await seedTemplate(cid(), wide);
    const e = await seedEntry(t.id, world.studentA1.id);
    const cells = Array.from({ length: 200 }, (_, i) => ["a", "b", "c"].map((k) => cell(`r${i + 1}`, k, "가".repeat(500)))).flat();
    const res = await write(sA, e.id, { cells }, '"1"');
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe("entry_too_large");
  });
});

describe("채점 완료 (POST entries/:entryId/grade)", () => {
  it("submitted → graded: graded_at·version+1, audit sheet.grade(학생 번호만), 스냅숏 없음. 채점 뒤에도 teacherOnly 값은 고칠 수 있고 상태는 그대로다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const res = await grade(sA, e.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    expect(await entryOf(res)).toMatchObject({ status: "graded", label: "채점 완료", version: 2 });
    const saved = await row(e.id);
    expect(saved.gradedAt).not.toBeNull();
    expect(saved.submittedAt).not.toBeNull();
    const snaps = await db.sheetEntryVersion.findMany({ where: { entryId: e.id } }); // 결정 S: 채점 완료 직후 상태의 스냅숏
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ reason: "grade", version: 2, status: "graded", studentId: world.studentA1.id });
    expect(snaps[0].gradedAt).not.toBeNull();
    const audit = await db.auditLog.findMany({ where: { action: "sheet.grade" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: cid(), target: e.id });
    expect(audit[0].meta).toEqual({ templateId: t.id, studentNumber: world.studentA1.number });
    expect(JSON.stringify(audit[0])).not.toContain(world.studentA1.name!);
    expect(access.calls).toEqual([]);

    expect((await write(sA, e.id, { cells: [cell("r1", "opinion", "채점 뒤 의견")], score: 20 }, '"2"')).status).toBe(200);
    expect(await row(e.id)).toMatchObject({ status: "graded", version: 3 });
    // 결정 S: 채점 뒤 고칠 때마다 regrade 스냅숏(직후 상태). 같은 값 재전송은 쓰지 않으므로 남지 않는다
    expect((await write(sA, e.id, { score: 20 }, '"3"')).status).toBe(200);
    expect((await write(sA, e.id, { score: 21 }, '"3"')).status).toBe(200);
    const regrades = await db.sheetEntryVersion.findMany({ where: { entryId: e.id, reason: "regrade" }, orderBy: { version: "asc" } });
    expect(regrades.map((v) => [v.version, Number(v.score)])).toEqual([[3, 20], [4, 21]]);
    expect(regrades[0].teacherJson).toEqual({ cells: { r1: { opinion: "채점 뒤 의견" } } });
  });

  it("draft·empty·이미 graded·portfolio는 409 not_gradable이고 아무것도 쓰지 않는다(결정 I)", async () => {
    const t = await seedTemplate(cid());
    const draft = await seedEntry(t.id, world.studentA1.id, { status: "draft" });
    const empty = await seedEntry(t.id, world.studentA2.id, { status: "empty" });
    const graded = await seedEntry((await seedTemplate(cid())).id, world.studentA1.id, { status: "graded" });
    const folio = await seedEntry((await seedTemplate(cid(), PORTFOLIO)).id, world.studentA1.id, { status: "draft" });
    const before = await dbSnapshot();
    for (const id of [draft.id, empty.id, graded.id, folio.id]) {
      const res = await grade(sA, id);
      expect(res.status, id).toBe(409);
      expect(await errorCode(res)).toBe("not_gradable");
    }
    expect(await dbSnapshot()).toBe(before);
  });

  it("관찰기록 표는 empty·draft에서 바로 기록 완료이고 last_saved_at·submitted_at·graded_at이 같은 시각이다(결정 H). reopen 뒤에는 draft", async () => {
    const o = await seedTemplate(cid(), OBSERVATION);
    const a = await entryOf(await create(sA, o.id, world.studentA1.id));
    const done = await grade(sA, a.id);
    expect(done.status).toBe(200);
    expect(await entryOf(done)).toMatchObject({ status: "graded", label: "기록 완료" });
    const saved = await row(a.id);
    expect(saved.lastSavedAt!.getTime()).toBe(saved.submittedAt!.getTime());
    expect(saved.gradedAt!.getTime()).toBe(saved.submittedAt!.getTime());
    expect((await reopen(sA, a.id)).status).toBe(200);
    expect(await row(a.id)).toMatchObject({ status: "draft", submittedAt: null, gradedAt: null });
    expect((await grade(sA, a.id)).status).toBe(200); // draft에서도 기록 완료
    expect(await db.auditLog.count({ where: { action: "sheet.submit" } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "sheet.grade" } })).toBe(2);
  });

  it("읽기 전용 학년도는 409 read_only, If-Match가 있으면 버전이 같을 때만 한다", async () => {
    const ro = await seedEntry((await seedTemplate(courseRO.id)).id, studentRO.id, { status: "submitted" });
    const res = await grade(sA, ro.id, null, courseRO.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const stale = await grade(sA, e.id, '"5"');
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("version_conflict");
    expect((await row(e.id)).status).toBe("submitted");
    expect((await grade(sA, e.id, '"1"')).status).toBe(200);
  });
});

describe("셀 메모", () => {
  it("POST는 upsert(없으면 201, 있으면 200), 엔트리 version은 올리지 않는다. PATCH·DELETE로 고치고 지운다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const created = await note(sA, e.id, { rowId: "r1", key: "memo", body: "첫 메모" });
    expect(created.status).toBe(201);
    const { note: n } = await json<{ note: { id: string; rowId: string; key: string; body: string } }>(created);
    expect(n).toMatchObject({ rowId: "r1", key: "memo", body: "첫 메모" });
    const stored = await db.cellNote.findUniqueOrThrow({ where: { id: n.id } });
    expect(stored).toMatchObject({ entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, columnKey: "memo" });

    const replaced = await note(sA, e.id, { rowId: "r1", key: "memo", body: "바꾼 메모" });
    expect(replaced.status).toBe(200);
    expect((await json<{ note: { id: string } }>(replaced)).note.id).toBe(n.id);
    expect(await db.cellNote.count({ where: { entryId: e.id } })).toBe(1);

    const edited = await editNote(sA, e.id, n.id, { body: "고친 메모" });
    expect(edited.status).toBe(200);
    expect((await db.cellNote.findUniqueOrThrow({ where: { id: n.id } })).body).toBe("고친 메모");
    expect((await entryOf(await view(sA, e.id))).notes.map((x) => x.body)).toEqual(["고친 메모"]);
    expect((await row(e.id)).version).toBe(1);

    expect((await dropNote(sA, e.id, n.id)).status).toBe(200);
    expect(await db.cellNote.count()).toBe(0);
    expect(access.calls).toEqual([]);
    expect(await db.auditLog.count()).toBe(0);
  });

  it("학생 열에만: teacherOnly 열·숨긴 열·모르는 열은 400(결정 L), 본문은 1~2000자, 행은 이 엔트리의 행", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const g = await seedTemplate(cid(), GROW);
    const ge = await seedEntry(g.id, world.studentA2.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    const before = await dbSnapshot();
    for (const body of [
      { rowId: "r1", key: "opinion", body: "x" }, // teacherOnly
      { rowId: "r1", key: "pt", body: "x" },
      { rowId: "r1", key: "old", body: "x" }, // 숨긴 열
      { rowId: "r1", key: "nope", body: "x" },
      { rowId: "r9", key: "memo", body: "x" }, // 고정 행 밖
      { rowId: "r1", key: "memo", body: "" },
      { rowId: "r1", key: "memo", body: "   " },
      { rowId: "r1", key: "memo", body: "가".repeat(2001) },
      { rowId: "r1", key: "memo", body: 5 },
      { rowId: "r1", key: "memo" },
      { rowId: "r1", key: "memo", body: "x", extra: 1 },
    ]) {
      const res = await note(sA, e.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await note(sA, ge.id, { rowId: "nope", key: "memo", body: "x" })).status).toBe(400);
    expect(await dbSnapshot()).toBe(before);
    expect((await note(sA, e.id, { rowId: "r1", key: "memo", body: "가".repeat(2000) })).status).toBe(201);
    expect((await note(sA, ge.id, { rowId: "g1", key: "memo", body: "x" })).status).toBe(201);
    // 관찰기록 표에는 학생 열이 없어 메모를 달 수 없다
    const o = await seedTemplate(cid(), OBSERVATION);
    const oe = await seedEntry(o.id, world.studentA1.id, { data: {} });
    expect((await note(sA, oe.id, { rowId: "r1", key: "obs", body: "x" })).status).toBe(400);
  });

  it("다른 엔트리의 메모 id로 PATCH·DELETE하면 403이고, 읽기 전용 학년도의 쓰기는 409(읽기는 허용)", async () => {
    const t = await seedTemplate(cid());
    const e1 = await seedEntry(t.id, world.studentA1.id);
    const e2 = await seedEntry(t.id, world.studentA2.id);
    const n2 = await db.cellNote.create({ data: { entryId: e2.id, studentId: world.studentA2.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "memo", body: "둘째 학생" } });
    const before = await dbSnapshot();
    expect((await editNote(sA, e1.id, n2.id, { body: "가로채기" })).status).toBe(403);
    expect((await dropNote(sA, e1.id, n2.id)).status).toBe(403);
    expect((await editNote(sA, e1.id, crypto.randomUUID(), { body: "x" })).status).toBe(403);
    expect(await dbSnapshot()).toBe(before);

    const ro = await seedEntry((await seedTemplate(courseRO.id)).id, studentRO.id);
    const nro = await db.cellNote.create({ data: { entryId: ro.id, studentId: studentRO.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "memo", body: "옛 메모" } });
    for (const res of [await note(sA, ro.id, { rowId: "r1", key: "memo", body: "x" }, courseRO.id), await editNote(sA, ro.id, nro.id, { body: "x" }, courseRO.id), await dropNote(sA, ro.id, nro.id, courseRO.id)]) {
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("read_only");
    }
    expect((await entryOf(await view(sA, ro.id, courseRO.id))).notes.map((n) => n.body)).toEqual(["옛 메모"]);
  });

  it("결정 D: assessment 메모는 채점 완료 전에는 학생에게 안 보이고 graded 뒤에 보이며, 재작성 허용 뒤에는 다시 숨는다. portfolio는 쓰자마자 보인다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const p = await seedTemplate(cid(), PORTFOLIO);
    const pe = await seedEntry(p.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    await note(sA, e.id, { rowId: "r1", key: "memo", body: "채점 메모" });
    await note(sA, pe.id, { rowId: "g1", key: "memo", body: "포트폴리오 메모" });
    const seen = async () => Object.fromEntries((await json<{ entries: MyEntry[] }>(await mine(st1))).entries.map((x) => [x.template.id, x.entry.notes.map((n) => n.body)]));
    expect(await seen()).toEqual({ [t.id]: [], [p.id]: ["포트폴리오 메모"] });
    expect((await grade(sA, e.id)).status).toBe(200);
    expect((await seen())[t.id]).toEqual(["채점 메모"]);
    expect((await reopen(sA, e.id)).status).toBe(200);
    expect((await seen())[t.id]).toEqual([]);
    expect((await entryOf(await view(sA, e.id))).notes.map((n) => n.body)).toEqual(["채점 메모"]); // 값은 보존, 교사는 계속 본다
  });
});

describe("재작성 허용의 If-Match (이슈 367)", () => {
  const submitted = async (courseId = cid(), studentId = world.studentA1.id) => seedEntry((await seedTemplate(courseId)).id, studentId, { status: "submitted", score: 4 });

  it("제출 버전으로 보낸 재작성 허용이 채점 완료 뒤에 늦게 오면 409 version_conflict와 current이고 아무것도 쓰지 않는다", async () => {
    const e = await submitted();
    expect((await grade(sA, e.id, '"1"')).status).toBe(200);
    const before = await dbSnapshot();
    const res = await reopen(sA, e.id, cid(), '"1"');
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ error: { code: "version_conflict" }, current: { id: e.id, status: "graded", version: 2, score: 4, student: { number: world.studentA1.number } } });
    expect(await dbSnapshot()).toBe(before);
    const saved = await row(e.id);
    expect(saved).toMatchObject({ status: "graded", version: 2, reopenedAt: null });
    expect(saved.gradedAt).not.toBeNull();
    expect(await db.sheetEntryVersion.count({ where: { entryId: e.id, reason: "reopen" } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "sheet.reopen", target: e.id } })).toBe(0);
  });

  it("버전이 같거나 헤더가 없으면 허용한다", async () => {
    const same = await submitted();
    const res = await reopen(sA, same.id, cid(), '"1"');
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"2"');
    const without = await submitted();
    expect((await grade(sA, without.id)).status).toBe(200);
    expect((await reopen(sA, without.id)).status).toBe(200);
    expect(await row(without.id)).toMatchObject({ status: "draft", version: 3 });
  });

  it("모양이 틀리면 400 if_match_required이고 쓰지 않는다", async () => {
    const e = await submitted();
    const before = await dbSnapshot();
    for (const bad of ["1", 'W/"1"', "*", "", '"2147483648"']) {
      const res = await reopen(sA, e.id, cid(), bad);
      expect(res.status, bad).toBe(400);
      expect(await errorCode(res), bad).toBe("if_match_required");
    }
    expect(await dbSnapshot()).toBe(before);
  });

  it("읽기 전용 학년도·허용할 수 없는 상태는 버전이 달라도 그 이유가 먼저다", async () => {
    const draft = await seedEntry((await seedTemplate(cid())).id, world.studentA1.id);
    const ro = await submitted(courseRO.id, studentRO.id);
    expect(await errorCode(await reopen(sA, draft.id, cid(), '"9"'))).toBe("not_reopenable");
    expect(await errorCode(await reopen(sA, ro.id, courseRO.id, '"9"'))).toBe("read_only");
  });

  it("다른 교사는 If-Match가 무엇이든 403이고 current가 없다", async () => {
    const e = await submitted();
    const before = await dbSnapshot();
    const responses = [
      ...(await Promise.all([null, '"1"', '"9"', "x"].map((v) => reopen(sB, e.id, cid(), v)))),
      ...(await Promise.all([null, '"1"', '"9"'].map((v) => reopen(sB, e.id, world.courseB.id, v)))),
    ];
    for (const res of responses) {
      expect(res.status).toBe(403);
      expect(await json(res)).not.toHaveProperty("current");
    }
    expect(await dbSnapshot()).toBe(before);
  });
});

describe("교사 간 격리·권한", () => {
  it("다른 교사(B)는 A 강좌의 모든 교사 라우트에서 403이고 DB가 바뀌지 않는다(소유 교사는 403이 아니다)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const n = await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "memo", body: "메모" } });
    const params = { courseId: cid(), entryId: e.id };
    await expectOtherTeacherForbidden(
      [
        { name: "목록", handler: listGet, method: "GET", path: `${base()}/templates/${t.id}/entries`, params: { courseId: cid(), templateId: t.id } },
        { name: "엔트리 만들기", handler: createPost, method: "POST", path: `${base()}/templates/${t.id}/entries`, params: { courseId: cid(), templateId: t.id }, body: { studentId: world.studentA2.id } },
        { name: "교사 보기", handler: entryGet, method: "GET", path: `${base()}/entries/${e.id}`, params },
        { name: "교사 쓰기", handler: entryPatch, method: "PATCH", path: `${base()}/entries/${e.id}`, params, body: { score: 1 } },
        { name: "채점 완료", handler: gradePost, method: "POST", path: `${base()}/entries/${e.id}/grade`, params, empty: true },
        { name: "메모 쓰기", handler: notesPost, method: "POST", path: `${base()}/entries/${e.id}/notes`, params, body: { rowId: "r1", key: "memo", body: "침입" } },
        { name: "메모 고치기", handler: notePatch, method: "PATCH", path: `${base()}/entries/${e.id}/notes/${n.id}`, params: { ...params, noteId: n.id }, body: { body: "침입" } },
        { name: "메모 지우기", handler: noteDelete, method: "DELETE", path: `${base()}/entries/${e.id}/notes/${n.id}`, params: { ...params, noteId: n.id } },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    expect(access.calls).toEqual([]);
  });

  it("교사 B가 자기 강좌 경로에 A 강좌의 엔트리·메모 id를 넣어도 403이고, 학생·무세션은 거부된다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const n = await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "memo", body: "메모" } });
    const c = world.courseB.id;
    const before = await dbSnapshot();
    for (const res of [
      await view(sB, e.id, c),
      await write(sB, e.id, { score: 1 }, '"1"', c),
      await grade(sB, e.id, null, c),
      await reopen(sB, e.id, c),
      await note(sB, e.id, { rowId: "r1", key: "memo", body: "x" }, c),
      await editNote(sB, e.id, n.id, { body: "x" }, c),
      await dropNote(sB, e.id, n.id, c),
    ]) {
      expect(res.status).toBe(403);
    }
    expect(await dbSnapshot()).toBe(before);
    for (const run of [(as: string | undefined) => view(as, e.id), (as: string | undefined) => write(as, e.id, { score: 1 }, '"1"'), (as: string | undefined) => grade(as, e.id), (as: string | undefined) => note(as, e.id, { rowId: "r1", key: "memo", body: "x" })]) {
      expect((await run(undefined)).status).toBe(401);
      expect((await run(st1)).status).toBe(403);
    }
    expect(await dbSnapshot()).toBe(before);
  });

  it("엔트리 id 형식 오류는 존재하지 않는 것과 같은 403이다", async () => {
    expect((await view(sA, "not-a-uuid")).status).toBe(403);
    expect((await view(sA, crypto.randomUUID())).status).toBe(403);
    expect((await grade(sA, crypto.randomUUID())).status).toBe(403);
  });
});

describe("채점 기록 보존 (사용자 결정 S)", () => {
  it("관찰기록 표의 기록 완료도 grade 스냅숏이고, 채점 전(submitted·draft)의 교사 쓰기는 스냅숏이 없다", async () => {
    const o = await seedTemplate(cid(), OBSERVATION);
    const oe = await entryOf(await create(sA, o.id, world.studentA1.id));
    await write(sA, oe.id, { cells: [cell("r1", "obs", "관찰")] }, '"1"');
    expect(await db.sheetEntryVersion.count({ where: { entryId: oe.id } })).toBe(0);
    expect((await grade(sA, oe.id)).status).toBe(200);
    expect((await db.sheetEntryVersion.findMany({ where: { entryId: oe.id } })).map((v) => [v.reason, v.status])).toEqual([["grade", "graded"]]);
    await write(sA, oe.id, { cells: [cell("r1", "obs", "관찰 고침")] }, '"3"');
    expect(await db.sheetEntryVersion.count({ where: { entryId: oe.id, reason: "regrade" } })).toBe(1);
  });

  it("grade·regrade는 periodic 50개 정리에서 제외된다(submit·reopen과 같다)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "draft" });
    const base = { entryId: e.id, studentId: world.studentA1.id, dataJson: {}, teacherJson: {}, status: "draft" as const };
    await db.sheetEntryVersion.createMany({
      data: [
        { ...base, version: 1000, reason: "grade", status: "graded", submittedAt: new Date(), gradedAt: new Date() },
        { ...base, version: 1001, reason: "regrade", status: "graded", submittedAt: new Date(), gradedAt: new Date() },
        ...Array.from({ length: PERIODIC_SNAPSHOT_KEEP + 2 }, (_, i) => ({ ...base, version: i + 10, reason: "periodic" as const })),
      ],
    });
    await saveEntryChanges({ studentId: world.studentA1.id, courseId: cid() }, e.id, 1, { cells: [cell("r1", "memo", "새 내용")], rows: { add: [], remove: [], order: [] } }, new Date(Date.now() + 365 * 86_400_000));
    expect(await db.sheetEntryVersion.count({ where: { entryId: e.id, reason: "periodic" } })).toBe(PERIODIC_SNAPSHOT_KEEP);
    expect(await db.sheetEntryVersion.count({ where: { entryId: e.id, reason: { in: ["grade", "regrade"] } } })).toBe(2);
  });
});

describe("리뷰 반영", () => {
  it("학생이 지워 메모만 남은 가변 행에도 교사가 teacherOnly 값을 쓸 수 있다", async () => {
    const g = await seedTemplate(cid(), GROW);
    const e = await seedEntry(g.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "gone", columnKey: "memo", body: "지운 행 메모" } });
    expect((await write(sA, e.id, { cells: [cell("gone", "opinion", "남은 메모 행의 의견")] }, '"1"')).status).toBe(200);
    expect((await write(sA, e.id, { cells: [cell("never", "opinion", "x")] }, '"2"')).status).toBe(400);
    expect((await entryOf(await view(sA, e.id))).removedRows).toEqual(["gone"]);
  });

  it("owner A도 교사 B의 강좌 경로로는 403이고, 같은 교사가 다른 강좌 경로에 이 엔트리 id를 넣어도 403이다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const n = await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "memo", body: "메모" } });
    const before = await dbSnapshot();
    for (const c of [world.courseB.id, courseMoved.id]) {
      for (const res of [
        await view(sA, e.id, c),
        await write(sA, e.id, { score: 1 }, '"1"', c),
        await grade(sA, e.id, null, c),
        await reopen(sA, e.id, c),
        await note(sA, e.id, { rowId: "r1", key: "memo", body: "x" }, c),
        await editNote(sA, e.id, n.id, { body: "x" }, c),
        await dropNote(sA, e.id, n.id, c),
      ]) {
        expect(res.status, c).toBe(403);
      }
    }
    // 다른 강좌 경로에 이 템플릿 id를 넣은 목록·만들기는 404
    expect((await list(sA, t.id, courseMoved.id)).status).toBe(404);
    expect((await create(sA, t.id, studentMoved.id, courseMoved.id)).status).toBe(404);
    expect(await dbSnapshot()).toBe(before);
  });

  it("이동한 학생에게 이미 엔트리가 있으면 엔트리 만들기는 404가 아니라 409 entry_exists다", async () => {
    const t = await seedTemplate(cid());
    const mover = await makeStudent({ course: world.courseA, number: 21, name: "이동생2" });
    const e = await seedEntry(t.id, mover.id);
    await db.student.update({ where: { id: mover.id }, data: { courseId: courseMoved.id, number: 78 } });
    const res = await create(sA, t.id, mover.id);
    expect(res.status).toBe(409);
    expect((await json<{ error: { code: string }; current: TeacherEntry }>(res)).current.id).toBe(e.id);
  });

  it("숨긴 열에 남은 메모는 고칠 수 없다(400)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const n = await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: "old", body: "옛 메모" } });
    expect((await editNote(sA, e.id, n.id, { body: "고침" })).status).toBe(400);
    expect((await dropNote(sA, e.id, n.id)).status).toBe(400);
  });

  it("학생 쓰기 응답에도 결정 D로 거른 notes가 실린다(portfolio는 바로, assessment는 graded 뒤)", async () => {
    const p = await seedTemplate(cid(), PORTFOLIO);
    const pe = await seedEntry(p.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    await note(sA, pe.id, { rowId: "g1", key: "memo", body: "바로 보이는 메모" });
    const res = await studentWrite(st1, pe.id, { cells: [cell("g1", "memo", "y")] }, '"1"');
    expect((await json<{ entry: { notes: { body: string }[] } }>(res)).entry.notes.map((x) => x.body)).toEqual(["바로 보이는 메모"]);
  });
});
