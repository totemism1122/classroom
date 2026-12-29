import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as courseGet, PATCH as coursePatch, DELETE as courseDelete } from "@/app/api/admin/courses/[courseId]/route";
import { PATCH as studentPatch } from "@/app/api/admin/courses/[courseId]/students/[id]/route";
import * as studentRoute from "@/app/api/admin/courses/[courseId]/students/[id]/route";
import { POST as moveRoute } from "@/app/api/admin/courses/[courseId]/students/[id]/move/route";
import { POST as reissueRoute } from "@/app/api/admin/courses/[courseId]/students/[id]/reissue/route";
import { POST as rosterRoute } from "@/app/api/admin/courses/[courseId]/students/roster/route";
import { GET as studentsList, POST as studentsCreate } from "@/app/api/admin/courses/[courseId]/students/route";
import { POST as slotsRoute } from "@/app/api/admin/courses/[courseId]/students/slots/route";
import { GET as coursesList, POST as coursesCreate } from "@/app/api/admin/courses/route";
import { PATCH as yearPatch } from "@/app/api/admin/school-years/[id]/route";
import { GET as yearsList, POST as yearsCreate } from "@/app/api/admin/school-years/route";
import { POST as rememberRoute } from "@/app/api/auth/remember/route";
import { POST as studentLogin } from "@/app/api/auth/student/route";
import { GET as me } from "@/app/api/me/route";
import { db } from "@/lib/db";
import { eraseStudent, previewErasure } from "@/modules/courses/erasure";
import * as audit from "@/modules/audit";
import { deleteCourse, getCourse, updateCourse } from "@/modules/courses/courses";
import { applyRoster, previewRoster } from "@/modules/courses/roster";
import { parseRosterText } from "@/modules/courses/roster-parse";
import { createStudent, issueSlots, listStudents, moveStudent, reissueCode, updateStudent } from "@/modules/courses/students";
import { generateCode, hashCode, isWellFormedCode } from "@/modules/auth/code";
import { REMEMBER_COOKIE } from "@/modules/auth/remember";
import { createSession } from "@/modules/auth/session";
import { TEST_CODE_PEPPER, TEST_SESSION_SECRET } from "../support/test-secrets";
import { errorCode, json, jsonRequest, rememberOf, routeCaller, sessionOf, setCookie, type RouteCall, type RouteHandler } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeTeacher, whilePasswordChangePending } from "./support/builders";
import { expectOtherTeacherForbidden, type IsolationRoute } from "./support/isolation";
import { resetRows } from "./support/reset";
import { seedAi, seedWork } from "./support/student-data";

// 코드 충돌을 만들어 보려고 실제 구현을 감싼다.
vi.mock("@/modules/auth/code", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/code")>();
  return { ...actual, generateCode: vi.fn(actual.generateCode) };
});
// 재발급 중 audit 실패 시 전체가 되돌려지는지 보려고 실제 구현을 감싼다.
vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return { ...actual, record: vi.fn(actual.record) };
});
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const YEAR = 2089;
const EXTRA_YEAR = 2088;

const call = routeCaller((token) => (cookie.token = token));

let tA: { id: string };
let tB: { id: string };
let year: { id: string };
let cA1: { id: string };
let cA2: { id: string };
let cB1: { id: string };
let sA: string; // 교사 A(owner) 세션
let sB: string; // 교사 B(teacher) 세션

const base = (courseId: string) => `/api/admin/courses/${courseId}/students`;
const asTeacher = async (teacherId: string) => (await createSession({ teacherId })).token;

const filesDir = mkdtempSync(join(tmpdir(), "classroom-courses-"));

beforeAll(() => {
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("CODE_PEPPER", TEST_CODE_PEPPER);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetRows();
  cookie.token = undefined;
  tA = await makeTeacher({ role: "owner" });
  tB = await makeTeacher({ role: "teacher" });
  year = await makeSchoolYear({ year: YEAR });
  // 두 교사가 같은 학년도·과목·학년·반의 강좌를 연다(ADR 0014): cA1과 cB1은 모두 수학 1학년 1반
  cA1 = await makeCourse({ teacher: tA, year, classNo: 1 });
  cA2 = await makeCourse({ teacher: tA, year, classNo: 2 });
  cB1 = await makeCourse({ teacher: tB, year, classNo: 1 });
  sA = await asTeacher(tA.id);
  sB = await asTeacher(tB.id);
});
afterEach(() => {
  vi.mocked(generateCode).mockClear();
  vi.mocked(audit.record).mockClear();
});

// ---- 도구 ----
type Issued = { student: { id: string; number: number; name: string | null; status: string }; code: string };
type Slots = { created: { number: number; code: string }[]; existing: number[] };

async function slots(courseId: string, count: number, as = sA) {
  const res = await call(slotsRoute, "POST", `${base(courseId)}/slots`, { as, body: { count }, params: { courseId } });
  expect(res.status).toBe(201);
  return json<Slots>(res);
}
const studentRow = (courseId: string, number: number) => db.student.findUniqueOrThrow({ where: { courseId_number: { courseId, number } } });

const loginWith = (code: string, opts: { remember?: boolean } = {}) =>
  call(studentLogin, "POST", "/api/auth/student", { body: { code, ...(opts.remember ? { remember: true } : {}) } });

const useRemember = (value: string) => rememberRoute(jsonRequest("/api/auth/remember", { remember: value }));
async function meAs(session: string) {
  cookie.token = session;
  return me();
}
const dumpDb = async () =>
  JSON.stringify({
    students: await db.student.findMany(),
    audit: await db.auditLog.findMany(),
    sessions: await db.session.findMany(),
    remember: await db.rememberToken.findMany(),
    attempts: await db.loginAttempt.findMany(),
  });

// ---------------------------------------------------------------------------------------------
describe("학년도 (owner만 쓰기, 모든 교사가 읽기)", () => {
  it("owner는 학년도를 만들 수 있고 teacher는 403, 무세션 401, 학생 세션 403", async () => {
    const body = { year: EXTRA_YEAR, startsOn: `${EXTRA_YEAR}-03-02`, endsOn: `${EXTRA_YEAR + 1}-02-28` };
    expect((await call(yearsCreate, "POST", "/api/admin/school-years", { as: sB, body })).status).toBe(403);
    expect((await call(yearsCreate, "POST", "/api/admin/school-years", { body })).status).toBe(401);
    expect(await db.schoolYear.count({ where: { year: EXTRA_YEAR } })).toBe(0);

    const res = await call(yearsCreate, "POST", "/api/admin/school-years", { as: sA, body });
    expect(res.status).toBe(201);
    expect((await json<{ schoolYear: Record<string, unknown> }>(res)).schoolYear).toMatchObject({ year: EXTRA_YEAR, startsOn: body.startsOn, endsOn: body.endsOn, readOnly: false });
    expect((await call(yearsCreate, "POST", "/api/admin/school-years", { as: sA, body })).status).toBe(409);
    const actions = (await db.auditLog.findMany({ where: { actorId: tA.id } })).map((a) => a.action);
    expect(actions).toContain("school_year.create");
  });

  it("강좌를 만드는 사이에 학년도가 지워지면 500이 아니라 400 '학년도를 찾을 수 없습니다'", async () => {
    const doomed = await makeSchoolYear({ year: EXTRA_YEAR - 1 });
    let pending!: Promise<Response>;
    // 지우기를 커밋하기 전에 강좌를 만든다: 읽기는 학년도를 보고, INSERT의 외래키 검사는 커밋을 기다린 뒤 실패한다.
    await db.$transaction(async (tx) => {
      await tx.schoolYear.delete({ where: { id: doomed.id } });
      pending = call(coursesCreate, "POST", "/api/admin/courses", { as: sA, body: { schoolYearId: doomed.id, subject: "국어", grade: 1, classNo: 1 } });
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const res = await pending;
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("학년도를 찾을 수 없습니다");
  });

  it("잘못된 연도·날짜·순서는 400", async () => {
    const post = (body: unknown) => call(yearsCreate, "POST", "/api/admin/school-years", { as: sA, body });
    expect((await post({ year: 1999, startsOn: "1999-03-02", endsOn: "2000-02-28" })).status).toBe(400);
    expect((await post({ year: EXTRA_YEAR, startsOn: "2088-02-30", endsOn: "2089-02-28" })).status).toBe(400);
    expect((await post({ year: EXTRA_YEAR, startsOn: "2088/03/02", endsOn: "2089-02-28" })).status).toBe(400);
    expect((await post({ year: EXTRA_YEAR, startsOn: "2089-02-28", endsOn: "2088-03-02" })).status).toBe(400);
    expect((await post({ year: EXTRA_YEAR, startsOn: "2088-03-02", endsOn: "2089-02-28", extra: 1 })).status).toBe(400);
  });

  it("모든 교사가 목록을 읽는다", async () => {
    for (const session of [sA, sB]) {
      const res = await call(yearsList, "GET", "/api/admin/school-years", { as: session });
      expect(res.status).toBe(200);
      expect((await json<{ schoolYears: { year: number }[] }>(res)).schoolYears.map((y) => y.year)).toContain(YEAR);
    }
    expect((await call(yearsList, "GET", "/api/admin/school-years")).status).toBe(401);
  });

  it("읽기 전용 전환은 owner만, 읽기 전용 학년도에는 강좌·명단을 쓰지 못한다", async () => {
    const patch = (session: string, readOnly: unknown) =>
      call(yearPatch, "PATCH", `/api/admin/school-years/${year.id}`, { as: session, body: { readOnly }, params: { id: year.id } });
    expect((await patch(sB, true)).status).toBe(403);
    expect((await patch(sA, "yes")).status).toBe(400);
    expect((await call(yearPatch, "PATCH", "/api/admin/school-years/nope", { as: sA, body: { readOnly: true }, params: { id: "nope" } })).status).toBe(404);
    expect((await patch(sA, true)).status).toBe(200);

    const create = await call(coursesCreate, "POST", "/api/admin/courses", { as: sA, body: { schoolYearId: year.id, subject: "과학", grade: 1, classNo: 5 } });
    expect(create.status).toBe(409);
    expect(await errorCode(create)).toBe("read_only");
    const slot = await call(slotsRoute, "POST", `${base(cA1.id)}/slots`, { as: sA, body: { count: 3 }, params: { courseId: cA1.id } });
    expect(slot.status).toBe(409);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(0);
    expect((await patch(sA, false)).status).toBe(200);
    expect((await call(slotsRoute, "POST", `${base(cA1.id)}/slots`, { as: sA, body: { count: 3 }, params: { courseId: cA1.id } })).status).toBe(201);
  });
});

// ---------------------------------------------------------------------------------------------
describe("강좌", () => {
  it("목록에는 내 강좌만 나오고 다른 교사의 강좌는 섞이지 않는다", async () => {
    const list = async (session: string) =>
      (await json<{ courses: { id: string; studentCount: number }[] }>(await call(coursesList, "GET", "/api/admin/courses", { as: session }))).courses;
    expect((await list(sA)).map((c) => c.id).sort()).toEqual([cA1.id, cA2.id].sort());
    expect((await list(sB)).map((c) => c.id)).toEqual([cB1.id]);
    await slots(cA1.id, 3);
    expect((await list(sA)).find((c) => c.id === cA1.id)?.studentCount).toBe(3);
  });

  it("만들면 teacher_id는 항상 본인이고, 본문의 teacherId는 거부한다", async () => {
    const make = (session: string, extra: Record<string, unknown> = {}) =>
      call(coursesCreate, "POST", "/api/admin/courses", { as: session, body: { schoolYearId: year.id, subject: "과학", grade: 2, classNo: 3, ...extra } });
    expect((await make(sA, { teacherId: tB.id })).status).toBe(400);
    const res = await make(sB);
    expect(res.status).toBe(201);
    const { course } = await json<{ course: { id: string } }>(res);
    expect((await db.course.findUniqueOrThrow({ where: { id: course.id } })).teacherId).toBe(tB.id);
    // 같은 교사가 같은 키로 또 만들면 409, 다른 교사는 같은 키로 만들 수 있다(ADR 0014)
    expect((await make(sB)).status).toBe(409);
    expect((await make(sA)).status).toBe(201);
    expect(await db.course.count({ where: { schoolYearId: year.id, subject: "과학", grade: 2, classNo: 3 } })).toBe(2);
  });

  it("DB 제약: 같은 교사의 같은 반 같은 과목은 막고, 다른 교사는 허용한다", async () => {
    await expect(db.course.create({ data: { schoolYearId: year.id, teacherId: tA.id, subject: "수학", grade: 1, classNo: 1 } })).rejects.toThrow();
    expect(await db.course.count({ where: { schoolYearId: year.id, subject: "수학", grade: 1, classNo: 1 } })).toBe(2); // cA1, cB1
  });

  it("잘못된 입력은 400, 없는 학년도는 400", async () => {
    const make = (body: Record<string, unknown>) => call(coursesCreate, "POST", "/api/admin/courses", { as: sA, body: { schoolYearId: year.id, subject: "과학", grade: 2, classNo: 3, ...body } });
    for (const bad of [{ subject: "" }, { subject: "x".repeat(31) }, { grade: 0 }, { grade: 7 }, { classNo: 100 }, { classNo: 1.5 }, { grade: "1" }, { schoolYearId: "nope" }, { schoolYearId: crypto.randomUUID() }]) {
      expect((await make(bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("조회·수정(자동 로그인 ON/OFF 포함)·삭제 - 학생이 있으면 삭제 409", async () => {
    const get = await call(courseGet, "GET", `/api/admin/courses/${cA1.id}`, { as: sA, params: { courseId: cA1.id } });
    expect(get.status).toBe(200);
    const patch = (body: unknown) => call(coursePatch, "PATCH", `/api/admin/courses/${cA1.id}`, { as: sA, body, params: { courseId: cA1.id } });
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect((await db.course.findUniqueOrThrow({ where: { id: cA1.id } })).rememberEnabled).toBe(true);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ teacherId: tB.id })).status).toBe(400);
    expect((await patch({ classNo: 2 })).status).toBe(409); // cA2와 같은 키

    await slots(cA1.id, 2);
    const del = (id: string) => call(courseDelete, "DELETE", `/api/admin/courses/${id}`, { as: sA, params: { courseId: id } });
    expect((await del(cA1.id)).status).toBe(409);
    expect((await del(cA2.id)).status).toBe(204);
    expect(await db.course.count({ where: { id: cA2.id } })).toBe(0);
    const actions = (await db.auditLog.findMany({ where: { actorId: tA.id } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["course.update", "course.delete", "student.slots_issue"]));
  });
});

// ---------------------------------------------------------------------------------------------
describe("슬롯 선발급 (인원 수 N)", () => {
  it("30개를 발급하면 30행, 코드 30개가 모두 다르고 DB에는 해시만 있다", async () => {
    const res = await call(slotsRoute, "POST", `${base(cA1.id)}/slots`, { as: sA, body: { count: 30 }, params: { courseId: cA1.id } });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await json<Slots>(res);
    expect(body.created.map((c) => c.number)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(body.existing).toEqual([]);
    const codes = body.created.map((c) => c.code);
    expect(new Set(codes).size).toBe(30);
    expect(codes.every(isWellFormedCode)).toBe(true);

    const rows = await db.student.findMany({ where: { courseId: cA1.id }, orderBy: { number: "asc" } });
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.codeHash)).size).toBe(30);
    expect(rows.every((r) => r.name === null && r.status === "active")).toBe(true);
    for (const created of body.created.slice(0, 5)) {
      expect(rows[created.number - 1].codeHash).toBe(await hashCode(created.code));
    }
    const dump = await dumpDb();
    for (const code of codes) expect(dump).not.toContain(code);
    const [log] = await db.auditLog.findMany({ where: { action: "student.slots_issue" } });
    expect(log.meta).toEqual({ requested: 30, created: 30 });
    expect(log.courseId).toBe(cA1.id);
  });

  it("다시 더 큰 N으로 발급하면 없는 번호만 새로 만들고 기존 코드는 그대로 둔다", async () => {
    await slots(cA1.id, 30);
    const before = new Map((await db.student.findMany({ where: { courseId: cA1.id } })).map((s) => [s.number, s.codeHash]));
    const again = await slots(cA1.id, 35);
    expect(again.created.map((c) => c.number)).toEqual([31, 32, 33, 34, 35]);
    expect(again.existing).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const after = await db.student.findMany({ where: { courseId: cA1.id } });
    expect(after).toHaveLength(35);
    for (const [number, hash] of before) expect(after.find((s) => s.number === number)?.codeHash).toBe(hash);
    // 같은 N을 또 부르면 아무것도 만들지 않고 audit도 남기지 않는다
    expect((await slots(cA1.id, 35)).created).toEqual([]);
    expect(await db.auditLog.count({ where: { action: "student.slots_issue" } })).toBe(2);
  });

  it("동시에 두 번 발급해도 번호는 한 번씩만 만들어진다", async () => {
    const [a, b] = await Promise.all([slots(cA1.id, 12), slots(cA1.id, 12)]);
    expect(a.created.length + b.created.length).toBe(12);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(12);
    const hashes = (await db.student.findMany({ where: { courseId: cA1.id } })).map((s) => s.codeHash);
    expect(new Set(hashes).size).toBe(12);
  });

  it("인원 수가 범위 밖이거나 정수가 아니면 400", async () => {
    for (const count of [0, -1, 100, 1.5, "30", null]) {
      const res = await call(slotsRoute, "POST", `${base(cA1.id)}/slots`, { as: sA, body: { count }, params: { courseId: cA1.id } });
      expect(res.status, String(count)).toBe(400);
    }
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(0);
  });

  it("이미 있는 학생의 코드와 해시가 겹치면 그 코드를 버리고 다시 뽑는다", async () => {
    await db.student.create({ data: { courseId: cA2.id, number: 1, codeHash: await hashCode("ABCD2345"), codeIssuedAt: new Date() } });
    vi.mocked(generateCode).mockReturnValueOnce("ABCD2345");
    const body = await slots(cA1.id, 1);
    expect(body.created).toHaveLength(1);
    expect(body.created[0].code).not.toBe("ABCD2345");
    expect(new Set((await db.student.findMany()).filter((s) => s.courseId === cA1.id || s.courseId === cA2.id).map((s) => s.codeHash)).size).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
describe("코드 해시 충돌 판정", () => {
  it("실제 unique 위반에서 code_hash와 번호 중복을 구분한다", async () => {
    const { isCodeHashConflict } = await import("@/modules/courses/codes");
    const hash = await hashCode("WXYZ6789");
    await db.student.create({ data: { courseId: cA1.id, number: 1, codeHash: hash, codeIssuedAt: new Date() } });
    const dupHash = await db.student.create({ data: { courseId: cA2.id, number: 1, codeHash: hash, codeIssuedAt: new Date() } }).catch((e: unknown) => e);
    const dupNumber = await db.student.create({ data: { courseId: cA1.id, number: 1, codeHash: "other", codeIssuedAt: new Date() } }).catch((e: unknown) => e);
    expect(isCodeHashConflict(dupHash)).toBe(true);
    expect(isCodeHashConflict(dupNumber)).toBe(false);
  });

  it("저장 중 code_hash가 겹치면 코드를 새로 만들어 다시 시도한다", async () => {
    const { withNewCodes } = await import("@/modules/courses/codes");
    const hash = await hashCode("WXYZ6789");
    await db.student.create({ data: { courseId: cA1.id, number: 1, codeHash: hash, codeIssuedAt: new Date() } });
    const seen: string[] = [];
    const created = await withNewCodes(1, async ([issued]) => {
      seen.push(issued.code);
      // 첫 시도에서 이미 있는 해시로 저장하려다 실패한 것처럼 만든다
      const codeHash = seen.length === 1 ? hash : issued.codeHash;
      return db.student.create({ data: { courseId: cA2.id, number: 1, codeHash, codeIssuedAt: new Date() } });
    });
    expect(seen).toHaveLength(2);
    expect(created.codeHash).toBe(await hashCode(seen[1]));
  });
});

// ---------------------------------------------------------------------------------------------
describe("명단 반영 (미리보기 → 확정)", () => {
  const post = (mode: string | null, body: unknown, opts: Partial<RouteCall> = {}, courseId = cA1.id, as = sA) =>
    call(rosterRoute, "POST", `${base(courseId)}/roster`, { as, body, params: { courseId }, query: mode === null ? "" : `?mode=${mode}`, ...opts });
  type Preview = { mode: string; issues: { line: number; message: string }[]; canApply: boolean; renamed: { number: number; from: string | null; to: string; inactive: boolean }[]; added: { number: number; name: string }[]; unchanged: number; missing: { number: number; name: string | null }[] };
  type Applied = { mode: string; renamed: Preview["renamed"]; added: { number: number; name: string; code: string }[]; unchanged: number; missing: Preview["missing"] };

  it("미리보기는 아무것도 쓰지 않고, 확정은 기존 번호에 이름만 붙이고 새 번호에 행+코드를 만들며 없는 번호는 보고만 한다", async () => {
    await slots(cA1.id, 5);
    const hashes = new Map((await db.student.findMany({ where: { courseId: cA1.id } })).map((s) => [s.number, s.codeHash]));
    const text = "번호\t이름\n1\t김하늘\n2\t이도윤\n３\t박서연\n7\t최지우\n";

    const preview = await post("preview", { text });
    expect(preview.status).toBe(200);
    const p = await json<Preview>(preview);
    expect(p).toMatchObject({ mode: "preview", canApply: true, unchanged: 0, issues: [] });
    expect(p.renamed.map((r) => r.number)).toEqual([1, 2, 3]);
    expect(p.added).toEqual([{ number: 7, name: "최지우" }]);
    expect(p.missing.map((m) => m.number)).toEqual([4, 5]);
    expect(JSON.stringify(p)).not.toMatch(/code/i);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(5); // 아무것도 쓰지 않았다
    expect(await db.student.count({ where: { courseId: cA1.id, name: { not: null } } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "roster.apply" } })).toBe(0);

    const res = await post("apply", { text });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const a = await json<Applied>(res);
    expect(a.renamed.map((r) => r.number)).toEqual([1, 2, 3]);
    expect(a.added).toHaveLength(1);
    expect(a.added[0]).toMatchObject({ number: 7, name: "최지우" });
    expect(isWellFormedCode(a.added[0].code)).toBe(true);
    expect(a.missing.map((m) => m.number)).toEqual([4, 5]);

    const rows = new Map((await db.student.findMany({ where: { courseId: cA1.id } })).map((s) => [s.number, s]));
    expect(rows.size).toBe(6); // 없는 번호(4, 5)를 지우지 않았다
    for (const n of [1, 2, 3]) expect(rows.get(n)?.codeHash).toBe(hashes.get(n)); // 코드 불변
    for (const n of [4, 5]) expect(rows.get(n)).toMatchObject({ name: null, codeHash: hashes.get(n) });
    expect(rows.get(1)?.name).toBe("김하늘");
    expect(rows.get(3)?.name).toBe("박서연"); // 전각 숫자
    expect(rows.get(7)?.codeHash).toBe(await hashCode(a.added[0].code));

    // 같은 명단을 다시 확정해도 바뀌는 것이 없다
    const again = await json<Applied>(await post("apply", { text }));
    expect(again).toMatchObject({ renamed: [], added: [], unchanged: 4 });
  });

  it("이미 이름이 있는 번호는 이름만 바뀌고 코드는 그대로다", async () => {
    await post("apply", { text: "1\t김하늘\n2\t이도윤" });
    const before = await studentRow(cA1.id, 1);
    const a = await json<Applied>(await post("apply", { text: "1\t김하나\n2\t이도윤" }));
    expect(a.renamed).toEqual([{ number: 1, from: "김하늘", to: "김하나", inactive: false }]);
    expect(a.unchanged).toBe(1);
    const after = await studentRow(cA1.id, 1);
    expect(after).toMatchObject({ name: "김하나", codeHash: before.codeHash });
    expect(after.codeIssuedAt.getTime()).toBe(before.codeIssuedAt.getTime());
  });

  it("미리보기는 비활성 번호의 이름 변경을 표시해 주고 쓰지 않는다(이슈 192)", async () => {
    await post("apply", { text: "1\t김하늘" });
    await db.student.updateMany({ where: { courseId: cA1.id, number: 1 }, data: { status: "inactive" } });
    const p = await json<Preview>(await post("preview", { text: "1\t전학생" }));
    expect(p.renamed).toEqual([{ number: 1, from: "김하늘", to: "전학생", inactive: true }]);
    expect(p.canApply).toBe(true); // 막지 않는다. 확인은 화면이 받는다
    expect((await studentRow(cA1.id, 1)).name).toBe("김하늘");
  });

  it("audit에는 번호와 개수만 있고 이름·코드는 없다", async () => {
    const a = await json<Applied>(await post("apply", { text: "1\t김하늘\n2\t이도윤" }));
    const [log] = await db.auditLog.findMany({ where: { action: "roster.apply" } });
    expect(log.meta).toEqual({ renamed: [], added: [1, 2], unchanged: 0, missing: [] });
    const dump = await dumpDb();
    for (const code of a.added.map((s) => s.code)) expect(dump).not.toContain(code);
    // 이름은 학생 행에는 있지만 audit에는 없다
    expect(JSON.stringify(await db.auditLog.findMany())).not.toMatch(/김하늘|이도윤/);
  });

  it("xlsx 업로드(fixture)도 같은 규칙으로 읽는다", async () => {
    const bytes = readFileSync(join(import.meta.dirname, "..", "unit", "fixtures", "roster.xlsx"));
    const preview = await json<Preview>(await post("preview", undefined, { raw: bytes, type: XLSX_TYPE }));
    expect(preview.added.map((s) => s.name)).toEqual(["김하늘", "이도윤", "박서연", "최지우", "정민준"]);
    const applied = await json<Applied>(await post("apply", undefined, { raw: bytes, type: XLSX_TYPE }));
    expect(applied.added.map((s) => s.number)).toEqual([1, 2, 3, 4, 5]);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(5);
  });

  it("오류가 있으면 미리보기는 줄 번호를 알리고(canApply false) 확정은 400이며 아무것도 쓰지 않는다", async () => {
    const text = "1\t김하늘\nabc\t이도윤\n1\t박서연";
    const p = await json<Preview>(await post("preview", { text }));
    expect(p.canApply).toBe(false);
    expect(p.issues.map((i) => i.line)).toEqual([2, 3]);
    const res = await post("apply", { text });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_roster");
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(0);
  });

  it("mode가 없거나 틀리면 400, 빈 명단·text 없음도 400", async () => {
    expect((await post(null, { text: "1\t가" })).status).toBe(400);
    expect((await post("dry", { text: "1\t가" })).status).toBe(400);
    expect((await post("apply", { text: "\n\n" })).status).toBe(400);
    expect((await post("apply", {})).status).toBe(400);
    expect((await post("apply", { text: 5 })).status).toBe(400);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(0);
  });

  it("Content-Type이 json·xlsx가 아니면 415, 1MB를 넘으면 413, 깨진 xlsx는 400", async () => {
    expect((await post("apply", undefined, { raw: "1\t가", type: "text/plain" })).status).toBe(415);
    expect((await post("apply", undefined, { raw: JSON.stringify({ text: "1\t가\n".repeat(400_000) }) })).status).toBe(413);
    expect((await post("apply", undefined, { raw: new Uint8Array(1024 * 1024 + 1), type: XLSX_TYPE })).status).toBe(413);
    expect((await post("apply", undefined, { raw: new Uint8Array([1, 2, 3]), type: XLSX_TYPE })).status).toBe(400);
  });

  it("동시에 확정해도 번호가 중복되지 않는다", async () => {
    const text = Array.from({ length: 10 }, (_, i) => `${i + 1}\t학생${i + 1}`).join("\n");
    const [a, b] = await Promise.all([post("apply", { text }), post("apply", { text })]);
    expect([a.status, b.status].every((s) => s === 200 || s === 409)).toBe(true);
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------
describe("재발급·이동·상태 변경", () => {
  // 학생 한 명을 코드 로그인까지 시켜 세션·remember를 갖춘다.
  async function loggedInStudent(courseId = cA1.id, number = 1) {
    await call(coursePatch, "PATCH", `/api/admin/courses/${courseId}`, { as: sA, body: { rememberEnabled: true }, params: { courseId } });
    const issued = await json<Issued>(
      await call(studentsCreate, "POST", base(courseId), { as: sA, body: { number, name: "가학생" }, params: { courseId } }),
    );
    const res = await loginWith(issued.code, { remember: true });
    expect(res.status).toBe(200);
    const session = sessionOf(res)!;
    const remember = rememberOf(res)!;
    expect(remember).toBeTruthy();
    expect((await meAs(session)).status).toBe(200);
    return { id: issued.student.id, code: issued.code, session, remember, courseId };
  }
  const reissue = (courseId: string, id: string, as = sA) =>
    call(reissueRoute, "POST", `${base(courseId)}/${id}/reissue`, { as, params: { courseId, id } });
  const move = (courseId: string, id: string, targetCourseId: unknown, as = sA, number?: unknown) =>
    call(moveRoute, "POST", `${base(courseId)}/${id}/move`, { as, body: { targetCourseId, number }, params: { courseId, id } });
  const patch = (courseId: string, id: string, body: unknown, as = sA) =>
    call(studentPatch, "PATCH", `${base(courseId)}/${id}`, { as, body, params: { courseId, id } });

  it("재발급: 새 코드를 주고, 구 코드 로그인 실패·구 세션 401·remember 401, 새 코드는 로그인된다", async () => {
    const s = await loggedInStudent();
    const res = await reissue(s.courseId, s.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const issued = await json<Issued>(res);
    expect(isWellFormedCode(issued.code)).toBe(true);
    expect(issued.code).not.toBe(s.code);
    expect(JSON.stringify(issued)).not.toMatch(/hash/i);

    expect((await loginWith(s.code)).status).toBe(401);
    expect((await meAs(s.session)).status).toBe(401);
    expect((await useRemember(s.remember)).status).toBe(401);
    expect(await db.session.count({ where: { studentId: s.id, revokedAt: null } })).toBe(0);
    expect(await db.rememberToken.count({ where: { studentId: s.id, revokedAt: null } })).toBe(0);

    const fresh = await loginWith(issued.code);
    expect(fresh.status).toBe(200);
    expect((await meAs(sessionOf(fresh)!)).status).toBe(200);
  });

  it("재발급 평문 코드는 DB·audit 어디에도 없고 audit에는 번호만 있다", async () => {
    const s = await loggedInStudent();
    const issued = await json<Issued>(await reissue(s.courseId, s.id));
    const dump = await dumpDb();
    expect(dump).not.toContain(issued.code);
    expect(dump).not.toContain(s.code);
    const [log] = await db.auditLog.findMany({ where: { action: "student.code_reissue" } });
    expect(log).toMatchObject({ actorId: tA.id, courseId: cA1.id, target: s.id, meta: { number: 1 } });
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain("가학생"); // 이름이 audit에 없다
  });

  it("재발급 중 audit 기록이 실패하면 코드·세션 모두 그대로다 (한 트랜잭션)", async () => {
    const s = await loggedInStudent();
    const before = await db.student.findUniqueOrThrow({ where: { id: s.id } });
    vi.mocked(audit.record).mockRejectedValueOnce(new Error("audit down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await reissue(s.courseId, s.id);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect((await db.student.findUniqueOrThrow({ where: { id: s.id } })).codeHash).toBe(before.codeHash);
    expect((await meAs(s.session)).status).toBe(200);
    expect((await loginWith(s.code)).status).toBe(200);
  });

  it("없는 학생·다른 강좌 학생·형식 오류는 404", async () => {
    const other = await json<Issued>(await call(studentsCreate, "POST", base(cA2.id), { as: sA, body: { number: 1 }, params: { courseId: cA2.id } }));
    expect((await reissue(cA1.id, crypto.randomUUID())).status).toBe(404);
    expect((await reissue(cA1.id, other.student.id)).status).toBe(404); // 내 다른 강좌의 학생도 이 강좌 경로로는 못 건드린다
    expect((await reissue(cA1.id, "nope")).status).toBe(404);
  });

  it("이동: 내 다른 강좌로 옮기면 코드는 그대로이고 세션·remember는 폐기된다", async () => {
    const s = await loggedInStudent();
    const res = await move(cA1.id, s.id, cA2.id);
    expect(res.status).toBe(200);
    expect(await db.student.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ courseId: cA2.id, number: 1 });
    expect((await meAs(s.session)).status).toBe(401);
    expect((await useRemember(s.remember)).status).toBe(401);
    // 코드는 그대로라 새 강좌 소속으로 다시 로그인된다
    const again = await loginWith(s.code);
    expect(again.status).toBe(200);
    expect((await json<{ courseId: string }>(again)).courseId).toBe(cA2.id);
    const [log] = await db.auditLog.findMany({ where: { action: "student.move" } });
    expect(log).toMatchObject({ courseId: cA1.id, meta: { number: 1, previousNumber: 1, fromCourseId: cA1.id, toCourseId: cA2.id } });
  });

  it("이동: 새 번호를 주면 그 번호로 옮기고 작성한 글·사진·AI 대화·코드는 그대로다. 개인 삭제는 작업 기록의 옛·새 번호를 지운다", async () => {
    const s = await loggedInStudent();
    await call(studentsCreate, "POST", base(cA2.id), { as: sA, body: { number: 1 }, params: { courseId: cA2.id } });
    const work = await seedWork({ studentId: s.id, courseId: cA1.id, teacherId: tA.id });
    await seedAi({ studentId: s.id, courseId: cA1.id, entryId: work.entry.id, question: "질문", answer: "답" });
    const mine = async () => ({
      entries: await db.sheetEntry.findMany({ where: { studentId: s.id } }),
      versions: await db.sheetEntryVersion.findMany({ where: { studentId: s.id } }),
      photos: await db.entryAttachment.findMany({ where: { studentId: s.id } }),
      notes: await db.cellNote.findMany({ where: { studentId: s.id } }),
      messages: await db.aiMessage.findMany({ where: { studentId: s.id }, orderBy: { createdAt: "asc" } }),
      codeHash: (await db.student.findUniqueOrThrow({ where: { id: s.id } })).codeHash,
    });
    const before = await mine();

    const res = await move(cA1.id, s.id, cA2.id, sA, 7);
    expect(res.status).toBe(200);
    expect((await json<{ student: { number: number } }>(res)).student.number).toBe(7);
    expect(await mine()).toEqual(before);
    expect((await json<{ courseId: string }>(await loginWith(s.code))).courseId).toBe(cA2.id);
    const logged = async () => (await db.auditLog.findFirstOrThrow({ where: { action: "student.move" } })).meta;
    expect(await logged()).toMatchObject({ number: 7, previousNumber: 1 });

    await db.student.update({ where: { id: s.id }, data: { status: "inactive" } });
    const scope = { teacherId: tA.id, courseId: cA2.id };
    await eraseStudent(scope, s.id, (await previewErasure(scope, s.id)).confirmText);
    expect(await logged()).toEqual({ fromCourseId: cA1.id, toCourseId: cA2.id });
  });

  it("이동: 새 번호가 이미 있으면(비활성 학생 포함) 409, 범위 밖·정수가 아니면 400, 남의 강좌는 번호를 줘도 403", async () => {
    const s = await loggedInStudent();
    const taken = await json<Issued>(await call(studentsCreate, "POST", base(cA2.id), { as: sA, body: { number: 5 }, params: { courseId: cA2.id } }));
    await db.student.update({ where: { id: taken.student.id }, data: { status: "inactive" } });
    const res = await move(cA1.id, s.id, cA2.id, sA, 5);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("number_taken");
    for (const bad of [0, 100, 1.5, "2", null]) expect((await move(cA1.id, s.id, cA2.id, sA, bad)).status).toBe(400);
    expect((await move(cA1.id, s.id, cB1.id, sA, 2)).status).toBe(403);
    expect(await db.student.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ courseId: cA1.id, number: 1 });
    expect((await meAs(s.session)).status).toBe(200);
  });

  it("이동: 대상 강좌에 같은 번호가 있으면 409이고 아무것도 바뀌지 않는다 (세션도 유지)", async () => {
    const s = await loggedInStudent();
    await call(studentsCreate, "POST", base(cA2.id), { as: sA, body: { number: 1 }, params: { courseId: cA2.id } });
    const res = await move(cA1.id, s.id, cA2.id);
    expect(res.status).toBe(409);
    expect(await db.student.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ courseId: cA1.id });
    expect((await meAs(s.session)).status).toBe(200);
  });

  it("이동: 대상이 다른 교사의 강좌이면 403, 같은 강좌·없는 강좌·형식 오류는 거부한다", async () => {
    const s = await loggedInStudent();
    const toB = await move(cA1.id, s.id, cB1.id);
    expect(toB.status).toBe(403);
    expect((await move(cA1.id, s.id, cA1.id)).status).toBe(400);
    expect((await move(cA1.id, s.id, crypto.randomUUID())).status).toBe(403);
    expect((await move(cA1.id, s.id, "nope")).status).toBe(400);
    expect((await move(cA1.id, s.id, undefined)).status).toBe(400);
    expect(await db.student.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ courseId: cA1.id });
    expect((await meAs(s.session)).status).toBe(200);
    expect(await db.student.count({ where: { courseId: cB1.id } })).toBe(0);
  });

  it("비활성화하면 세션·remember가 폐기되고 로그인되지 않으며, 다시 활성화하면 같은 코드로 로그인된다", async () => {
    const s = await loggedInStudent();
    const res = await patch(s.courseId, s.id, { status: "inactive" });
    expect(res.status).toBe(200);
    expect((await json<{ student: { status: string } }>(res)).student.status).toBe("inactive");
    expect((await meAs(s.session)).status).toBe(401);
    expect((await useRemember(s.remember)).status).toBe(401);
    expect((await loginWith(s.code)).status).toBe(401);
    expect((await patch(s.courseId, s.id, { status: "active" })).status).toBe(200);
    expect((await loginWith(s.code)).status).toBe(200);
    const logs = await db.auditLog.findMany({ where: { action: "student.update" }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => l.meta)).toEqual([
      { number: 1, fields: ["status"], status: "inactive" },
      { number: 1, fields: ["status"], status: "active" },
    ]);
  });

  it("이름·번호 변경: 번호 충돌 409, 이름 null로 비우기, 잘못된 값 400 (코드는 바뀌지 않는다)", async () => {
    const s = await loggedInStudent();
    const other = await json<Issued>(await call(studentsCreate, "POST", base(cA1.id), { as: sA, body: { number: 2, name: "나학생" }, params: { courseId: cA1.id } }));
    const before = await db.student.findUniqueOrThrow({ where: { id: s.id } });
    expect((await patch(cA1.id, s.id, { number: 2 })).status).toBe(409);
    expect((await patch(cA1.id, s.id, { number: 3, name: "김  하늘" })).status).toBe(200);
    expect(await db.student.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ number: 3, name: "김 하늘", codeHash: before.codeHash });
    expect((await patch(cA1.id, other.student.id, { name: null })).status).toBe(200);
    expect((await db.student.findUniqueOrThrow({ where: { id: other.student.id } })).name).toBeNull();
    for (const bad of [{}, { name: "" }, { name: 5 }, { number: 0 }, { number: 100 }, { status: "gone" }, { codeHash: "x" }, { code: "ABCD2345" }]) {
      expect((await patch(cA1.id, s.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await meAs(s.session)).status).toBe(200); // 이름·번호 변경은 세션을 끊지 않는다
  });

  it("학생 한 명 추가: 번호 중복 409, 이름은 생략 가능, 목록에는 코드 정보가 없다", async () => {
    const make = (body: unknown) => call(studentsCreate, "POST", base(cA1.id), { as: sA, body, params: { courseId: cA1.id } });
    const created = await make({ number: 4 });
    expect(created.status).toBe(201);
    expect((await json<Issued>(created)).student.name).toBeNull();
    expect((await make({ number: 4, name: "다학생" })).status).toBe(409);
    expect((await make({ number: 0 })).status).toBe(400);
    const list = await call(studentsList, "GET", base(cA1.id), { as: sA, params: { courseId: cA1.id } });
    const text = JSON.stringify(await json(list));
    expect(text).not.toMatch(/codeHash|code_hash|"code"/);
  });
});

// ---------------------------------------------------------------------------------------------
describe("교사 간 격리와 가드", () => {
  type Route = { name: string; student?: true; handler: RouteHandler; method: string; path: (c: string, s: string) => string; params: (c: string, s: string) => Record<string, string>; body?: (target: string) => unknown; query?: string };
  const routes: Route[] = [
    { name: "강좌 조회", handler: courseGet, method: "GET", path: (c) => `/api/admin/courses/${c}`, params: (c) => ({ courseId: c }) },
    { name: "강좌 수정", handler: coursePatch, method: "PATCH", path: (c) => `/api/admin/courses/${c}`, params: (c) => ({ courseId: c }), body: () => ({ subject: "해킹" }) },
    { name: "강좌 삭제", handler: courseDelete, method: "DELETE", path: (c) => `/api/admin/courses/${c}`, params: (c) => ({ courseId: c }) },
    { name: "명단 조회", handler: studentsList, method: "GET", path: (c) => base(c), params: (c) => ({ courseId: c }) },
    { name: "학생 추가", handler: studentsCreate, method: "POST", path: (c) => base(c), params: (c) => ({ courseId: c }), body: () => ({ number: 20, name: "침입" }) },
    { name: "슬롯 발급", handler: slotsRoute, method: "POST", path: (c) => `${base(c)}/slots`, params: (c) => ({ courseId: c }), body: () => ({ count: 40 }) },
    { name: "명단 미리보기", handler: rosterRoute, method: "POST", path: (c) => `${base(c)}/roster`, params: (c) => ({ courseId: c }), body: () => ({ text: "1\t침입" }), query: "?mode=preview" },
    { name: "명단 반영", handler: rosterRoute, method: "POST", path: (c) => `${base(c)}/roster`, params: (c) => ({ courseId: c }), body: () => ({ text: "1\t침입" }), query: "?mode=apply" },
    { name: "학생 수정", student: true, handler: studentPatch, method: "PATCH", path: (c, s) => `${base(c)}/${s}`, params: (c, s) => ({ courseId: c, id: s }), body: () => ({ name: "침입" }) },
    { name: "학생 상태 변경", student: true, handler: studentPatch, method: "PATCH", path: (c, s) => `${base(c)}/${s}`, params: (c, s) => ({ courseId: c, id: s }), body: () => ({ status: "inactive" }) },
    { name: "재발급", student: true, handler: reissueRoute, method: "POST", path: (c, s) => `${base(c)}/${s}/reissue`, params: (c, s) => ({ courseId: c, id: s }) },
    { name: "이동", student: true, handler: moveRoute, method: "POST", path: (c, s) => `${base(c)}/${s}/move`, params: (c, s) => ({ courseId: c, id: s }), body: (target) => ({ targetCourseId: target }) },
  ];

  async function seedA() {
    await slots(cA1.id, 3);
    await call(rosterRoute, "POST", `${base(cA1.id)}/roster`, { as: sA, body: { text: "1\t가학생\n2\t나학생\n3\t다학생" }, params: { courseId: cA1.id }, query: "?mode=apply" });
    return db.student.findMany({ where: { courseId: cA1.id }, orderBy: { number: "asc" } });
  }
  const send = (r: Route, courseId: string, studentId: string, opts: Partial<RouteCall> & { target?: string } = {}) =>
    call(r.handler, r.method, r.path(courseId, studentId), { body: r.body?.(opts.target ?? cB1.id), params: r.params(courseId, studentId), query: r.query, ...opts });

  // 표 한 줄을 소유 강좌·학생·이동 대상이 정해진 요청으로 바꾼다. 같은 표를 아래 시험들이 그대로 쓴다.
  // target은 요청한 교사(B)가 이동 대상으로 삼는 자기 강좌, ownerTarget은 소유 교사의 양성 대조가 쓰는 자기 강좌다.
  const rowsFor = (courseId: string, studentId: string, target: string, ownerTarget: string): IsolationRoute[] =>
    routes.map((r) => ({
      name: r.name,
      handler: r.handler,
      method: r.method,
      path: r.path(courseId, studentId),
      params: r.params(courseId, studentId),
      query: r.query,
      body: r.body?.(target),
      ownerBody: r.body?.(ownerTarget),
    }));

  it("교사 B가 교사 A의 강좌·명단·학생에 하는 모든 요청은 403이고 데이터는 그대로다", async () => {
    const [student] = await seedA();
    await expectOtherTeacherForbidden(rowsFor(cA1.id, student.id, cB1.id, cA2.id), { call, session: sB, teacherId: tB.id, ownerSession: sA });
  });

  it("교사 A도 교사 B의 강좌에는 똑같이 403이다", async () => {
    await slots(cB1.id, 2, sB);
    const [student] = await db.student.findMany({ where: { courseId: cB1.id } });
    const cB2 = await makeCourse({ teacher: tB, year, classNo: 2 });
    await expectOtherTeacherForbidden(rowsFor(cB1.id, student.id, cA1.id, cB2.id), { call, session: sA, teacherId: tA.id, ownerSession: sB });
  });

  it("A의 학생을 B의 강좌로 이동하는 것도 403 (B 강좌 경로로 A의 학생을 건드려도 404)", async () => {
    const [student] = await seedA();
    // A가 자기 학생을 B의 강좌로 이동: 대상이 남의 강좌 → 403
    const toB = await call(moveRoute, "POST", `${base(cA1.id)}/${student.id}/move`, { as: sA, body: { targetCourseId: cB1.id }, params: { courseId: cA1.id, id: student.id } });
    expect(toB.status).toBe(403);
    // B가 자기 강좌 경로에 A의 학생 id를 넣어 건드려도 학생 조회가 courseId로 걸려 404
    for (const r of routes.filter((x) => x.student)) {
      const res = await send(r, cB1.id, student.id, { as: sB, target: cB1.id });
      expect([404, 400], r.name).toContain(res.status);
    }
    expect(await db.student.findUniqueOrThrow({ where: { id: student.id } })).toMatchObject({ courseId: cA1.id, name: "가학생", status: "active" });
  });

  it("강좌 목록·학년도 읽기는 로그인한 교사 모두 되고, 다른 교사 강좌 id 추측은 존재 여부를 드러내지 않는다 (없는 강좌도 같은 403)", async () => {
    const real = await send(routes[0], cA1.id, cA1.id, { as: sB });
    const missing = await send(routes[0], crypto.randomUUID(), cA1.id, { as: sB });
    const malformed = await send(routes[0], "nope", cA1.id, { as: sB });
    for (const res of [real, missing, malformed]) expect(res.status).toBe(403);
    expect(await json(real)).toEqual(await json(missing));
  });

  it("무세션 401, 학생 세션 403, 임시 비밀번호 교체 전 교사 세션 403 - 모든 라우트", async () => {
    const [student] = await seedA();
    const studentSession = (await createSession({ studentId: student.id })).token;
    const extra = [
      { name: "강좌 목록", handler: coursesList, method: "GET", path: () => "/api/admin/courses", params: () => ({}) } as Route,
      { name: "강좌 생성", handler: coursesCreate, method: "POST", path: () => "/api/admin/courses", params: () => ({}), body: () => ({ schoolYearId: year.id, subject: "과학", grade: 1, classNo: 9 }) } as Route,
      { name: "학년도 목록", handler: yearsList, method: "GET", path: () => "/api/admin/school-years", params: () => ({}) } as Route,
      { name: "학년도 생성", handler: yearsCreate, method: "POST", path: () => "/api/admin/school-years", params: () => ({}), body: () => ({ year: EXTRA_YEAR, startsOn: "2088-03-02", endsOn: "2089-02-28" }) } as Route,
      { name: "학년도 수정", handler: yearPatch, method: "PATCH", path: () => `/api/admin/school-years/${year.id}`, params: () => ({ id: year.id }), body: () => ({ readOnly: true }) } as Route,
    ];
    for (const r of [...routes, ...extra]) {
      const none = await send(r, cA1.id, student.id, { as: undefined });
      expect(none.status, `${r.name} 무세션`).toBe(401);
      const asStudent = await send(r, cA1.id, student.id, { as: studentSession });
      expect(asStudent.status, `${r.name} 학생`).toBe(403);
    }
    // 강좌 소유 교사(tA)의 정상 세션이 교체 전 상태인 동안은 모든 라우트가 403이다
    await whilePasswordChangePending(tA.id, async () => {
      for (const r of [...routes, ...extra]) {
        const pending = await send(r, cA1.id, student.id, { as: sA });
        expect(pending.status, `${r.name} 교체 전`).toBe(403);
      }
    });
    expect(await db.schoolYear.count({ where: { year: EXTRA_YEAR } })).toBe(0);
    expect(await db.course.count({ where: { classNo: 9 } })).toBe(0);
    expect(await db.student.count({ where: { courseId: cA1.id, name: "침입" } })).toBe(0);
  });

  it("다른 사이트에서 온 요청(Origin 불일치)은 쓰기 라우트에서 403", async () => {
    const [student] = await seedA();
    for (const r of routes.filter((x) => x.method !== "GET")) {
      const res = await send(r, cA1.id, student.id, { as: sA, origin: "https://evil.test", target: cA2.id });
      expect(res.status, r.name).toBe(403);
    }
    expect(await db.student.count({ where: { courseId: cA1.id } })).toBe(3);
    expect(await db.course.count({ where: { id: cA1.id } })).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe("읽기 전용 학년도: 폐기성 작업만 허용", () => {
  it("비활성화와 재발급은 되고, 이름 변경·재활성화·이동·명단 반영은 409", async () => {
    const issued = await slots(cA1.id, 2);
    const [s1, s2] = await db.student.findMany({ where: { courseId: cA1.id }, orderBy: { number: "asc" } });
    await db.schoolYear.update({ where: { id: year.id }, data: { readOnly: true } });

    const patch = (id: string, body: unknown) => call(studentPatch, "PATCH", `${base(cA1.id)}/${id}`, { as: sA, body, params: { courseId: cA1.id, id } });
    const reissue = await call(reissueRoute, "POST", `${base(cA1.id)}/${s1.id}/reissue`, { as: sA, params: { courseId: cA1.id, id: s1.id } });
    expect(reissue.status).toBe(200);
    expect((await json<Issued>(reissue)).code).not.toBe(issued.created[0].code);
    expect((await patch(s2.id, { status: "inactive" })).status).toBe(200);

    expect((await patch(s2.id, { status: "active" })).status).toBe(409);
    expect((await patch(s1.id, { name: "새이름" })).status).toBe(409);
    expect((await patch(s1.id, { status: "inactive", name: "새이름" })).status).toBe(409);
    expect((await patch(s1.id, { number: 9 })).status).toBe(409);
    const move = await call(moveRoute, "POST", `${base(cA1.id)}/${s1.id}/move`, { as: sA, body: { targetCourseId: cA2.id }, params: { courseId: cA1.id, id: s1.id } });
    expect(move.status).toBe(409);
    const roster = await call(rosterRoute, "POST", `${base(cA1.id)}/roster`, { as: sA, body: { text: "1\t가" }, params: { courseId: cA1.id }, query: "?mode=apply" });
    expect(roster.status).toBe(409);
    expect(await db.student.findUniqueOrThrow({ where: { id: s2.id } })).toMatchObject({ status: "inactive", name: null });
  });
});

describe("읽기 전용 학년도: 로그인 유지 끄기", () => {
  const patch = (body: unknown, courseId = cA1.id) =>
    call(coursePatch, "PATCH", `/api/admin/courses/${courseId}`, { as: sA, body, params: { courseId } });
  const setReadOnly = (readOnly: boolean) => db.schoolYear.update({ where: { id: year.id }, data: { readOnly } });
  const remembered = async (courseId: string) => (await db.course.findUniqueOrThrow({ where: { id: courseId } })).rememberEnabled;

  it("끄기만 허용하고(접근을 끊는 작업), 켜기와 다른 필드 변경은 409이며, 섞이면 부분 적용 없이 409", async () => {
    await db.course.update({ where: { id: cA1.id }, data: { rememberEnabled: true } });
    await setReadOnly(true);

    // 다른 필드, 켜기, 섞기는 모두 409이고 아무것도 바뀌지 않는다
    for (const body of [{ subject: "과학" }, { classNo: 9 }, { rememberEnabled: false, subject: "과학" }, { rememberEnabled: false, grade: 2 }]) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(await errorCode(res)).toBe("read_only");
    }
    expect(await db.course.findUniqueOrThrow({ where: { id: cA1.id } })).toMatchObject({ subject: "수학", grade: 1, classNo: 1, rememberEnabled: true });
    expect(await db.auditLog.count({ where: { action: "course.update", courseId: cA1.id } })).toBe(0);

    // 끄기는 된다. 한 번 더 끄는 것도 된다(멱등). 바뀐 것이 없으면 audit을 남기지 않는다.
    expect((await patch({ rememberEnabled: false })).status).toBe(200);
    expect(await remembered(cA1.id)).toBe(false);
    expect((await patch({ rememberEnabled: false })).status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "course.update", courseId: cA1.id } })).toBe(1);

    // 켜기는 읽기 전용 학년도에서 막힌다
    const on = await patch({ rememberEnabled: true });
    expect(on.status).toBe(409);
    expect(await errorCode(on)).toBe("read_only");
    expect(await remembered(cA1.id)).toBe(false);

    // 학년도가 쓸 수 있게 되면 켜기도 다시 된다
    await setReadOnly(false);
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect(await remembered(cA1.id)).toBe(true);
  });

  it("남의 강좌는 읽기 전용이어도 끄지 못하고(403), 서비스 직접 호출도 같다", async () => {
    await db.course.update({ where: { id: cA1.id }, data: { rememberEnabled: true } });
    await setReadOnly(true);
    const other = await call(coursePatch, "PATCH", `/api/admin/courses/${cA1.id}`, { as: sB, body: { rememberEnabled: false }, params: { courseId: cA1.id } });
    expect(other.status).toBe(403);
    await expect(updateCourse(tB.id, cA1.id, { rememberEnabled: false })).rejects.toMatchObject({ status: 403 });
    expect(await remembered(cA1.id)).toBe(true);
  });

  it("끄면 이미 발급된 remember 토큰이 거부된다(쿠키도 지워진다). 이미 열린 세션은 그대로다", async () => {
    await db.course.update({ where: { id: cA1.id }, data: { rememberEnabled: true } });
    const { code } = await json<Issued>(await call(studentsCreate, "POST", base(cA1.id), { as: sA, body: { number: 1, name: "가학생" }, params: { courseId: cA1.id } }));
    const login = await loginWith(code, { remember: true });
    expect(login.status).toBe(200);
    const session = sessionOf(login)!;
    // 대조군: 켜져 있는 동안은 remember로 들어가진다(회전된 새 쿠키를 받는다)
    const used = await useRemember(rememberOf(login)!);
    expect(used.status).toBe(200);
    const rotated = rememberOf(used)!;
    expect(rotated).toBeTruthy();

    await setReadOnly(true);
    expect((await patch({ rememberEnabled: false })).status).toBe(200);

    const rejected = await useRemember(rotated);
    expect(rejected.status).toBe(401);
    expect(setCookie(rejected, REMEMBER_COOKIE)).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    // 이미 열린 학생 세션은 끊지 않는다(세션 수명은 그대로)
    expect((await meAs(session)).status).toBe(200);
  });

  it("끄면 토큰이 폐기되어, 끄고 다시 켠 뒤에도 옛 쿠키는 거부된다. 다른 강좌의 토큰은 남는다", async () => {
    await db.course.updateMany({ where: { id: { in: [cA1.id, cA2.id] } }, data: { rememberEnabled: true } });
    const enroll = async (courseId: string) => {
      const { code } = await json<Issued>(await call(studentsCreate, "POST", base(courseId), { as: sA, body: { number: 1, name: "가학생" }, params: { courseId } }));
      const login = await loginWith(code, { remember: true });
      expect(login.status).toBe(200);
      return rememberOf(login)!;
    };
    const old1 = await enroll(cA1.id);
    const other = await enroll(cA2.id);

    // 쓸 수 있는 학년도에서도 끄기는 토큰을 폐기한다(읽기 전용 여부와 무관)
    expect((await patch({ rememberEnabled: false })).status).toBe(200);
    expect(await db.rememberToken.count({ where: { student: { courseId: cA1.id }, revokedAt: null } })).toBe(0);
    expect(await db.rememberToken.count({ where: { student: { courseId: cA1.id }, revokedAt: { not: null } } })).toBe(1);
    expect(await db.rememberToken.count({ where: { student: { courseId: cA2.id }, revokedAt: null } })).toBe(1);

    // 다시 켜도 옛 쿠키는 되살아나지 않는다
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect((await useRemember(old1)).status).toBe(401);
    // 다른 강좌의 토큰은 그대로 쓸 수 있다
    expect((await useRemember(other)).status).toBe(200);
  });

  it("읽기 전용 학년도에서 끈 뒤 읽기 전용을 풀고 다시 켜도 옛 쿠키는 거부된다", async () => {
    await db.course.update({ where: { id: cA1.id }, data: { rememberEnabled: true } });
    const { code } = await json<Issued>(await call(studentsCreate, "POST", base(cA1.id), { as: sA, body: { number: 1, name: "가학생" }, params: { courseId: cA1.id } }));
    const remember = rememberOf(await loginWith(code, { remember: true }))!;
    await setReadOnly(true);
    expect((await patch({ rememberEnabled: false })).status).toBe(200);
    await setReadOnly(false);
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect((await useRemember(remember)).status).toBe(401);
  });

  it("audit(course.update)에 rememberEnabled 값이 남는다", async () => {
    await db.course.update({ where: { id: cA1.id }, data: { rememberEnabled: true } });
    expect((await patch({ rememberEnabled: false })).status).toBe(200);
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect((await patch({ subject: "과학" })).status).toBe(200);
    // 실제로 바뀐 값만 남는다: 같은 값을 다시 보내는 요청은 기록이 없고, 섞인 요청은 바뀐 필드만 fields에 든다
    expect((await patch({ rememberEnabled: true })).status).toBe(200);
    expect((await patch({ subject: "과학" })).status).toBe(200);
    expect((await patch({ subject: "과학", classNo: 7, rememberEnabled: true })).status).toBe(200);
    const logs = await db.auditLog.findMany({ where: { action: "course.update", courseId: cA1.id }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => l.meta)).toEqual([
      { fields: ["rememberEnabled"], rememberEnabled: false },
      { fields: ["rememberEnabled"], rememberEnabled: true },
      { fields: ["subject"] },
      { fields: ["classNo"] },
    ]);
  });
});

describe("학생 하드 삭제는 없다 (ADR 0009)", () => {
  it("학생 라우트에 DELETE 핸들러가 없다", () => {
    expect("DELETE" in studentRoute).toBe(false);
  });
});

// 라우트의 가드와 서비스의 소유 검사가 서로 가리지 않도록, 가드를 거치지 않고 서비스를 직접 부른다.
describe("서비스 직접 호출: 남의 teacherId는 가드 없이도 403", () => {
  const forbidden = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(error, "거부되어야 한다").toBeDefined();
    expect((error as { status?: number }).status).toBe(403);
  };

  it("교사 B의 id로 교사 A의 강좌·명단·학생을 다루는 모든 서비스 함수가 403", async () => {
    await slots(cA1.id, 2);
    const [student] = await db.student.findMany({ where: { courseId: cA1.id }, orderBy: { number: "asc" } });
    const before = JSON.stringify(await db.student.findMany({ orderBy: [{ courseId: "asc" }, { number: "asc" }] }));
    const at = new Date();
    const parsed = parseRosterText("1\t침입");

    await forbidden(getCourse(tB.id, cA1.id));
    await forbidden(updateCourse(tB.id, cA1.id, { subject: "해킹" }));
    await forbidden(deleteCourse(tB.id, cA1.id));
    await forbidden(listStudents(tB.id, cA1.id));
    await forbidden(createStudent(tB.id, cA1.id, { number: 30, name: null }, at));
    await forbidden(issueSlots(tB.id, cA1.id, 10, at));
    await forbidden(previewRoster(tB.id, cA1.id, parsed));
    await forbidden(applyRoster(tB.id, cA1.id, parsed, at));
    await forbidden(updateStudent(tB.id, cA1.id, student.id, { status: "inactive" }, at));
    await forbidden(reissueCode(tB.id, cA1.id, student.id, at));
    await forbidden(moveStudent(tB.id, cA1.id, student.id, cB1.id, at));
    expect(JSON.stringify(await db.student.findMany({ orderBy: [{ courseId: "asc" }, { number: "asc" }] }))).toBe(before);
    expect(await db.auditLog.count({ where: { actorId: tB.id } })).toBe(0);
  });

  it("내 강좌 경로에 남의 학생 id를 넣으면 404, 이동 대상이 남의 강좌면 403 (서비스 직접)", async () => {
    await slots(cA1.id, 1);
    await slots(cB1.id, 1, sB);
    const [mine] = await db.student.findMany({ where: { courseId: cA1.id } });
    const [theirs] = await db.student.findMany({ where: { courseId: cB1.id } });
    const at = new Date();
    const notFound = async (promise: Promise<unknown>) => expect(((await promise.then(() => undefined, (e: unknown) => e)) as { status?: number }).status).toBe(404);

    await notFound(reissueCode(tA.id, cA1.id, theirs.id, at));
    await notFound(updateStudent(tA.id, cA1.id, theirs.id, { status: "inactive" }, at));
    await notFound(moveStudent(tA.id, cA1.id, theirs.id, cA2.id, at));
    await forbidden(moveStudent(tA.id, cA1.id, mine.id, cB1.id, at));
    expect(await db.student.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ courseId: cB1.id, status: "active" });
    expect(await db.student.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ courseId: cA1.id });
  });
});
