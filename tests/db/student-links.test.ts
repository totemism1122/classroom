import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as studentRoute from "@/app/api/admin/courses/[courseId]/students/[id]/route";
import * as rosterRoute from "@/app/api/admin/courses/[courseId]/students/roster/route";
import * as linkRoute from "@/app/api/admin/student-links/[linkId]/route";
import * as linksRoute from "@/app/api/admin/student-links/route";
import * as eraseRoute from "@/app/api/admin/courses/[courseId]/students/[id]/erase/route";
import { POST as movePost } from "@/app/api/admin/courses/[courseId]/students/[id]/move/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { dbSnapshot } from "./support/isolation";
import { resetDb } from "./support/reset";

// 두 과목 학생 묶기(ADR 0038, 이슈 297). 라우트 핸들러를 실제 DB로 부른다. 묶기는 아직 아무 권한도 주지 않는다(바꾸기는 3/3).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

const call = routeCaller((token) => (cookie.token = token));
let world: World;
let math: { id: string };
let science: { id: string };
let sA: string;
let sB: string;

type Course = { id: string };
const student = (course: Course, number: number, name: string | null = "한두리", status?: "inactive") => makeStudent({ course, number, name, status });

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
});
beforeEach(async () => {
  await resetDb();
  world = await makeWorld();
  math = world.courseA;
  science = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학", classNo: 1 });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
});
afterAll(async () => {
  await db.$disconnect();
});

const PATH = "/api/admin/student-links";
type Overview = { candidates: { name: string; homonym: boolean; students: { id: string; grade: number; classNo: number }[] }[]; links: { members: { id: string; inactive: boolean }[] }[] };
const overview = async (res: Response) => json<Overview>(res);
const list = (as = sA, yearId = world.year.id) => call(linksRoute.GET, "GET", PATH, { as, query: `?schoolYearId=${yearId}` });
/** 화면이 보내는 것처럼 지금 DB의 이름을 함께 보낸다(names로 덮으면 화면이 본 옛 이름). */
const link = async (groups: string[][], as = sA, names: Record<string, string> = {}) => {
  const rows = await db.student.findMany({ where: { id: { in: groups.flat() } }, select: { id: true, name: true } });
  const nameOf = (id: string) => names[id] ?? rows.find((r) => r.id === id)?.name ?? "없음";
  return call(linksRoute.POST, "POST", PATH, { as, body: { groups: groups.map((g) => g.map((id) => ({ id, name: nameOf(id) }))) } });
};
const unlink = (linkId: string, as = sA) => call(linkRoute.DELETE, "DELETE", `${PATH}/${linkId}`, { as, params: { linkId }, empty: true });
const members = async () => (await db.studentLinkMember.findMany({ orderBy: { studentId: "asc" } })).map((m) => m.studentId).sort();
const actions = async (action: string) => (await db.auditLog.findMany({ where: { action } })).map((a) => ({ courseId: a.courseId, target: a.target }));

describe("DB 제약(코드에 버그가 있어도 막는다)", () => {
  const insert = async (teacherId: string, yearId: string, rows: { studentId: string; courseId: string; teacherId?: string; yearId?: string }[]) => {
    const linkRow = await db.studentLink.create({ data: { teacherId, schoolYearId: yearId } });
    for (const r of rows) {
      await db.$executeRaw`INSERT INTO student_link_members (link_id, student_id, course_id, teacher_id, school_year_id)
        VALUES (${linkRow.id}::uuid, ${r.studentId}::uuid, ${r.courseId}::uuid, ${r.teacherId ?? teacherId}::uuid, ${r.yearId ?? yearId}::uuid)`;
    }
  };

  it("다른 교사의 강좌 학생은 어떤 teacher_id를 적어도 넣을 수 없다", async () => {
    const mine = await student(math, 11);
    const theirs = await student(world.courseB, 11);
    await expect(insert(world.teacherA.id, world.year.id, [{ studentId: mine.id, courseId: math.id }, { studentId: theirs.id, courseId: world.courseB.id }])).rejects.toThrow(/23503|foreign key/i);
    await db.studentLink.deleteMany();
    await expect(
      insert(world.teacherA.id, world.year.id, [{ studentId: mine.id, courseId: math.id }, { studentId: theirs.id, courseId: world.courseB.id, teacherId: world.teacherB.id }]),
    ).rejects.toThrow(/23503|foreign key/i);
  });

  it("다른 학년도, 한 강좌의 두 명, 한 학생의 두 묶음은 거부한다", async () => {
    const other = await makeSchoolYear({ year: 2095 });
    const old = await makeCourse({ teacher: world.teacherA, year: other, subject: "국어" });
    const a = await student(math, 11);
    const b = await student(math, 12);
    const c = await student(old, 11);
    await expect(insert(world.teacherA.id, world.year.id, [{ studentId: c.id, courseId: old.id }])).rejects.toThrow(/23503|foreign key/i);
    await expect(insert(world.teacherA.id, world.year.id, [{ studentId: a.id, courseId: math.id }, { studentId: b.id, courseId: math.id }])).rejects.toThrow(/23505|unique/i);
    await db.studentLink.deleteMany();
    const s = await student(science, 11);
    await insert(world.teacherA.id, world.year.id, [{ studentId: a.id, courseId: math.id }, { studentId: s.id, courseId: science.id }]);
    await expect(insert(world.teacherA.id, world.year.id, [{ studentId: a.id, courseId: math.id }])).rejects.toThrow(/23505|unique/i);
  });
});

describe("후보와 묶기", () => {
  it("같은 이름이 내 두 강좌에 있으면 후보로 보이고, 저절로 묶이지 않는다. 이름 없음·비활성·남의 강좌는 빠진다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await student(math, 12, null);
    await student(science, 13, null);
    await student(math, 14, "비활", "inactive");
    await student(science, 14, "비활");
    await student(world.courseB, 15, "한두리");
    const body = await overview(await list());
    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0]).toMatchObject({ name: "한두리", homonym: false });
    expect(body.candidates[0].students.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    expect(body.candidates[0].students[0]).toMatchObject({ grade: 1, classNo: 1 });
    expect(body.links).toEqual([]);
    expect(await members()).toEqual([]);
  });

  it("한 강좌에 같은 이름이 둘이면 동명이인으로 표시한다", async () => {
    await student(math, 11);
    await student(math, 12);
    await student(science, 11);
    const body = await overview(await list());
    expect(body.candidates[0].homonym).toBe(true);
    expect(body.candidates[0].students).toHaveLength(3);
  });

  it("같은 과목의 두 반에 같은 이름이 있어도 동명이인이다", async () => {
    const seventh = await makeCourse({ teacher: world.teacherA, year: world.year, subject: (await db.course.findUniqueOrThrow({ where: { id: math.id } })).subject, classNo: 7 });
    await student(math, 11);
    await student(seventh, 11);
    expect((await overview(await list())).candidates[0].homonym).toBe(true);
  });

  it("409 문구는 어느 학생 때문인지와, 비활성 학생이 자리를 차지하면 할 일을 알린다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await link([[a.id, b.id]]);
    await db.student.update({ where: { id: a.id }, data: { status: "inactive" } });
    const other = await student(math, 12);
    const res = await link([[b.id, other.id]]);
    expect(res.status).toBe(409);
    const { error } = await json<{ error: { message: string } }>(res);
    expect(error.message).toMatch(/1학년 1반 11번 한두리\(비활성\).*1학년 1반 12번 한두리.*풀고 다시 묶어/);
    expect((await overview(await list())).links[0].members.find((m) => m.id === a.id)).toMatchObject({ inactive: true });
  });

  it("묶으면 구성원과 학생마다 한 줄의 감사 기록이 남고, 후보에서 빠진다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    expect((await link([[a.id, b.id]])).status).toBe(200);
    expect(await members()).toEqual([a.id, b.id].sort());
    expect((await actions("student.link")).sort((x, y) => x.courseId!.localeCompare(y.courseId!))).toEqual(
      [{ courseId: math.id, target: a.id }, { courseId: science.id, target: b.id }].sort((x, y) => x.courseId.localeCompare(y.courseId)),
    );
    const body = await overview(await list());
    expect(body.candidates).toEqual([]);
    expect(body.links).toHaveLength(1);
    expect(body.links[0].members.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    // 묶기는 세션·권한에 아무 영향이 없다
    expect(await db.session.count({ where: { studentId: { not: null } } })).toBe(0);
  });

  it("세 번째 과목은 기존 묶음에 더해진다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await link([[a.id, b.id]]);
    const korean = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "국어" });
    const c = await student(korean, 11);
    const body = await overview(await list());
    expect(body.candidates[0].students.map((s) => s.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect((await link([[a.id, c.id]])).status).toBe(200);
    expect(await db.studentLink.count()).toBe(1);
    expect(await members()).toEqual([a.id, b.id, c.id].sort());
    expect(await actions("student.link")).toHaveLength(3);
  });

  it("한 묶음이라도 안 되면 모두 되돌린다: 남의 학생, 한 강좌 두 명, 한 명, 다른 두 묶음, 비활성", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    const c = await student(math, 12, "둘째");
    const d = await student(science, 12, "둘째");
    const theirs = await student(world.courseB, 11);
    const off = await student(science, 13, "셋째", "inactive");
    for (const bad of [[c.id, theirs.id], [c.id, a.id], [c.id], [c.id, off.id], [c.id, c.id], [c.id, crypto.randomUUID()]]) {
      const before = await dbSnapshot();
      const res = await link([[a.id, b.id], bad]);
      expect([400, 404, 409], JSON.stringify(bad)).toContain(res.status);
      expect(await dbSnapshot()).toBe(before);
    }
    await link([[a.id, b.id], [c.id, d.id]]);
    expect((await link([[a.id, d.id]])).status).toBe(409);
  });

  it("읽기 전용 학년도에서는 묶지 못하고 푸는 것은 된다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await link([[a.id, b.id]]);
    const [row] = await db.studentLink.findMany();
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    const c = await student(math, 12, "둘째");
    const d = await student(science, 12, "둘째");
    const res = await link([[c.id, d.id]]);
    expect([res.status, await errorCode(res)]).toEqual([409, "read_only"]);
    expect((await unlink(row.id)).status).toBe(200);
    expect(await members()).toEqual([]);
  });

  it("풀면 묶음이 사라지고 학생마다 한 줄 남는다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await link([[a.id, b.id]]);
    const [row] = await db.studentLink.findMany();
    expect((await unlink(row.id)).status).toBe(200);
    expect(await db.studentLink.count()).toBe(0);
    expect(await actions("student.unlink")).toHaveLength(2);
    expect((await unlink(row.id)).status).toBe(404);
  });
});

describe("교사 간 격리", () => {
  it("교사 B는 A의 학생을 후보·묶음으로 보지 못하고 묶거나 풀지 못한다", async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    const c = await student(math, 12, "둘째");
    const d = await student(science, 12, "둘째");
    await link([[a.id, b.id]]);
    const [row] = await db.studentLink.findMany();
    const before = await dbSnapshot();
    const seen = await overview(await list(sB));
    expect(seen).toMatchObject({ candidates: [], links: [] });
    for (const id of [a.id, b.id, c.id, d.id]) expect(JSON.stringify(seen)).not.toContain(id);
    expect((await link([[c.id, d.id]], sB)).status).toBe(404);
    expect((await unlink(row.id, sB)).status).toBe(404);
    expect(await dbSnapshot()).toBe(before);
  });

  it("학생 세션·무세션은 거부한다", async () => {
    const s = (await createSession({ studentId: world.studentA1.id })).token;
    for (const [as, status] of [[s, 403], [undefined, 401]] as const) {
      expect((await call(linksRoute.GET, "GET", PATH, { as, query: `?schoolYearId=${world.year.id}` })).status).toBe(status);
      expect((await call(linksRoute.POST, "POST", PATH, { as, body: { groups: [] } })).status).toBe(status);
      expect((await call(linkRoute.DELETE, "DELETE", `${PATH}/x`, { as, params: { linkId: crypto.randomUUID() }, empty: true })).status).toBe(status);
    }
  });
});

describe("이동·이름 바꿈·개인 삭제 때 구성원", () => {
  const linked = async () => {
    const a = await student(math, 11);
    const b = await student(science, 11);
    await link([[a.id, b.id]]);
    return { a, b };
  };

  it("다른 강좌로 옮기면 묶음에서 빠지고, 둘 미만이면 묶음이 지워진다", async () => {
    const { a, b } = await linked();
    const target = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
    const res = await call(movePost, "POST", `/api/admin/courses/${math.id}/students/${a.id}/move`, {
      as: sA, params: { courseId: math.id, id: a.id }, body: { targetCourseId: target.id },
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ unlinked: true });
    expect(await members()).toEqual([]);
    expect(await db.studentLink.count()).toBe(0);
    expect((await actions("student.unlink")).map((x) => x.target).sort()).toEqual([a.id, b.id].sort());
  });

  it("셋 중 하나를 옮기면 나머지 둘은 묶인 채 남는다", async () => {
    const { a, b } = await linked();
    const korean = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "국어" });
    const c = await student(korean, 11);
    await link([[a.id, c.id]]);
    const target = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
    await call(movePost, "POST", `/api/admin/courses/${math.id}/students/${a.id}/move`, { as: sA, params: { courseId: math.id, id: a.id }, body: { targetCourseId: target.id } });
    expect(await members()).toEqual([b.id, c.id].sort());
    expect(await actions("student.unlink")).toHaveLength(1);
  });

  it("이름을 고치면 빠지고, 번호만 고치거나 같은 이름이면 그대로다", async () => {
    const { a, b } = await linked();
    const patch = (body: unknown) => call(studentRoute.PATCH, "PATCH", `/api/admin/courses/${math.id}/students/${a.id}`, { as: sA, params: { courseId: math.id, id: a.id }, body });
    expect((await patch({ number: 30 })).status).toBe(200);
    expect((await patch({ name: "한두리" })).status).toBe(200);
    expect(await members()).toEqual([a.id, b.id].sort());
    expect((await patch({ name: "다른이" })).status).toBe(200);
    expect(await members()).toEqual([]);
    expect(await actions("student.unlink")).toHaveLength(2);
  });

  const roster = (text: string) =>
    call(rosterRoute.POST, "POST", `/api/admin/courses/${math.id}/students/roster`, { as: sA, params: { courseId: math.id }, query: "?mode=apply", body: { text } });

  it("명단을 다시 올려 번호의 이름이 바뀌면 그 행이 빠지고 몇 명인지 알려 준다", async () => {
    const { a, b } = await linked();
    const same = await roster("11\t한두리");
    expect(await json(same)).toMatchObject({ unlinked: 0 });
    expect(await members()).toEqual([a.id, b.id].sort());
    const res = await roster("11\t새학생");
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ unlinked: 1 });
    expect(await members()).toEqual([]);
    expect((await actions("student.unlink")).map((x) => x.target).sort()).toEqual([a.id, b.id].sort());
  });

  it("화면에서 본 이름과 지금 이름이 다르면 묶지 않는다", async () => {
    const a = await student(math, 11, "새학생");
    const b = await student(science, 11);
    expect((await link([[a.id, b.id]], sA, { [a.id]: "한두리" })).status).toBe(409);
    expect(await members()).toEqual([]);
  });

  it("개인 삭제는 구성원을 지우고 다른 과목의 학생과 자료는 남긴다", async () => {
    const { a, b } = await linked();
    await db.student.update({ where: { id: a.id }, data: { status: "inactive" } });
    const res = await call(eraseRoute.POST, "POST", `/api/admin/courses/${math.id}/students/${a.id}/erase`, {
      as: sA, params: { courseId: math.id, id: a.id }, body: { confirm: "11 한두리" },
    });
    expect(res.status).toBe(200);
    expect(await db.student.count({ where: { id: b.id } })).toBe(1);
    expect(await members()).toEqual([]);
    expect(await db.studentLink.count()).toBe(0);
    expect((await db.auditLog.findMany({ where: { action: "student.link" } })).filter((l) => l.target === a.id)).toEqual([]);
  });
});
