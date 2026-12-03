import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE as closureDelete } from "@/app/api/admin/school-years/[id]/closures/[closureId]/route";
import { GET as closuresGet, POST as closuresPost } from "@/app/api/admin/school-years/[id]/closures/route";
import { db } from "@/lib/db";
import { getBudgetSnapshot } from "@/modules/ai/budget";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { resetDb } from "./support/reset";

// 이슈 #151 / ADR 0024 4·6절: 휴업일 API. owner만, 읽기 전용 학년도 409, 학년도 밖 400, 겹침 허용(합집합), 남은 수업일에 반영.
const NOW = new Date("2094-12-02T03:00:00Z"); // 2094-12-02(목) 12:00 KST, 학년도 2094-03-02~2095-02-28 안
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let year: { id: string };
let oldYear: { id: string };
let sessionOwner: string;
let sessionTeacher: string;
let sessionStudent: string;

const path = (id: string) => `/api/admin/school-years/${id}/closures`;
const list = (id: string, as: string | undefined) => call(closuresGet, "GET", path(id), { as, params: { id } });
const add = (id: string, as: string | undefined, body: unknown) => call(closuresPost, "POST", path(id), { as, params: { id }, body });
const remove = (id: string, closureId: string, as: string | undefined) => call(closureDelete, "DELETE", `${path(id)}/${closureId}`, { as, params: { id, closureId } });
const WINTER = { startsOn: "2094-12-20", endsOn: "2095-01-31", title: "겨울방학" };

beforeAll(async () => {
  await resetDb();
  const owner = await makeTeacher({ role: "owner" });
  const teacher = await makeTeacher({ role: "teacher" });
  year = await makeSchoolYear();
  oldYear = await makeSchoolYear({ year: 2093, readOnly: true });
  const course = await makeCourse({ teacher: owner, year });
  const student = await makeStudent({ course });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sessionOwner = (await createSession({ teacherId: owner.id })).token;
  sessionTeacher = (await createSession({ teacherId: teacher.id })).token;
  sessionStudent = (await createSession({ studentId: student.id })).token;
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  vi.setSystemTime(NOW);
  await db.schoolClosure.deleteMany();
  await db.auditLog.deleteMany({ where: { action: { startsWith: "school_closure." } } });
});
afterEach(() => {
  cookie.token = undefined;
});

describe("권한 표", () => {
  it("owner만 읽고 쓴다: 일반 교사·학생 403, 무세션 401, DB는 그대로", async () => {
    const seeded = (await db.schoolClosure.create({ data: { schoolYearId: year.id, startsOn: new Date("2094-12-24"), endsOn: new Date("2094-12-25"), title: "성탄" } })).id;
    for (const [as, status] of [[sessionTeacher, 403], [sessionStudent, 403], [undefined, 401]] as const) {
      expect((await list(year.id, as)).status).toBe(status);
      expect((await add(year.id, as, WINTER)).status).toBe(status);
      expect((await remove(year.id, seeded, as)).status).toBe(status);
    }
    expect(await db.schoolClosure.count()).toBe(1);
    expect((await list(year.id, sessionOwner)).status).toBe(200);
  });
});

describe("휴업일 추가·목록·삭제", () => {
  it("추가하면 201과 함께 목록에 시작일 순으로 보이고 감사 기록이 남는다(이름은 싣지 않는다)", async () => {
    const res = await add(year.id, sessionOwner, WINTER);
    expect(res.status).toBe(201);
    const { closure } = await json<{ closure: { id: string; startsOn: string; endsOn: string; title: string } }>(res);
    expect(closure).toMatchObject(WINTER);
    expect((await add(year.id, sessionOwner, { startsOn: "2094-12-24", endsOn: "2094-12-24", title: "성탄절" })).status).toBe(201);
    const body = await json<{ schoolYear: { year: number }; closures: { title: string }[] }>(await list(year.id, sessionOwner));
    expect(body.schoolYear.year).toBe(2094);
    expect(body.closures.map((c) => c.title)).toEqual(["겨울방학", "성탄절"]);
    const audit = await db.auditLog.findMany({ where: { action: "school_closure.create" } });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain("겨울방학");
  });

  it("남은 수업일에 바로 반영된다(추가하면 줄고 지우면 돌아온다)", async () => {
    const before = (await getBudgetSnapshot(NOW)).remainingSchoolDays;
    expect(before).toBe(22);
    const added = await add(year.id, sessionOwner, { startsOn: "2094-12-07", endsOn: "2094-12-09", title: "재량휴업" }); // 월~수
    expect((await getBudgetSnapshot(NOW)).remainingSchoolDays).toBe(before - 3);
    const { closure } = await json<{ closure: { id: string } }>(added);
    expect((await remove(year.id, closure.id, sessionOwner)).status).toBe(200);
    expect((await getBudgetSnapshot(NOW)).remainingSchoolDays).toBe(before);
    expect(await db.auditLog.count({ where: { action: "school_closure.delete" } })).toBe(1);
  });

  it("기간이 겹쳐도 허용하고 합집합으로 센다", async () => {
    const before = (await getBudgetSnapshot(NOW)).remainingSchoolDays;
    expect((await add(year.id, sessionOwner, { startsOn: "2094-12-07", endsOn: "2094-12-09", title: "가" })).status).toBe(201);
    expect((await add(year.id, sessionOwner, { startsOn: "2094-12-08", endsOn: "2094-12-10", title: "나" })).status).toBe(201);
    expect((await getBudgetSnapshot(NOW)).remainingSchoolDays).toBe(before - 4); // 7·8·9·10일
  });

  it("학년도의 경계 날짜는 허용하고 밖은 400이다", async () => {
    expect((await add(year.id, sessionOwner, { startsOn: "2094-03-02", endsOn: "2094-03-02", title: "시작일" })).status).toBe(201);
    expect((await add(year.id, sessionOwner, { startsOn: "2095-02-28", endsOn: "2095-02-28", title: "종료일" })).status).toBe(201);
    for (const body of [
      { startsOn: "2094-03-01", endsOn: "2094-03-05", title: "앞" },
      { startsOn: "2095-02-27", endsOn: "2095-03-01", title: "뒤" },
      { startsOn: "2093-12-24", endsOn: "2093-12-25", title: "작년" },
    ]) {
      const res = await add(year.id, sessionOwner, body);
      expect(res.status, body.title).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect(await db.schoolClosure.count()).toBe(2);
  });

  it("형식 오류는 400이다(시작 > 종료, 없는 날짜, 이름 없음·61자, 알 수 없는 키)", async () => {
    for (const body of [
      { startsOn: "2094-12-10", endsOn: "2094-12-09", title: "거꾸로" },
      { startsOn: "2094-02-30", endsOn: "2094-12-09", title: "없는 날" },
      { startsOn: "2094-12-09", endsOn: "2094-12-09", title: "" },
      { startsOn: "2094-12-09", endsOn: "2094-12-09", title: "가".repeat(61) },
      { startsOn: "2094-12-09", endsOn: "2094-12-09" },
      { startsOn: "2094-12-09", endsOn: "2094-12-09", title: "x", extra: 1 },
    ]) {
      expect((await add(year.id, sessionOwner, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await add(year.id, sessionOwner, { startsOn: "2094-12-09", endsOn: "2094-12-09", title: "가".repeat(60) })).status).toBe(201);
    expect(await db.schoolClosure.count()).toBe(1);
  });

  it("없는 학년도·다른 학년도의 휴업일 id는 404이고 형식이 틀린 id도 404다", async () => {
    const missing = crypto.randomUUID();
    expect((await list(missing, sessionOwner)).status).toBe(404);
    expect((await add(missing, sessionOwner, WINTER)).status).toBe(404);
    expect((await list("nope", sessionOwner)).status).toBe(404);
    const closure = await db.schoolClosure.create({ data: { schoolYearId: year.id, startsOn: new Date("2094-12-24"), endsOn: new Date("2094-12-24"), title: "성탄절" } });
    expect((await remove(missing, closure.id, sessionOwner)).status).toBe(404);
    expect((await remove(year.id, crypto.randomUUID(), sessionOwner)).status).toBe(404);
    expect((await remove(year.id, "nope", sessionOwner)).status).toBe(404);
    expect(await db.schoolClosure.count()).toBe(1);
  });
});

describe("읽기 전용 학년도", () => {
  it("읽기는 되고 추가·삭제는 409 read_only이며 DB가 바뀌지 않는다", async () => {
    const closure = await db.schoolClosure.create({ data: { schoolYearId: oldYear.id, startsOn: new Date("2093-12-24"), endsOn: new Date("2093-12-24"), title: "성탄절" } });
    expect((await list(oldYear.id, sessionOwner)).status).toBe(200);
    const added = await add(oldYear.id, sessionOwner, { startsOn: "2093-12-25", endsOn: "2093-12-25", title: "추가" });
    expect(added.status).toBe(409);
    expect(await errorCode(added)).toBe("read_only");
    const removed = await remove(oldYear.id, closure.id, sessionOwner);
    expect(removed.status).toBe(409);
    expect(await errorCode(removed)).toBe("read_only");
    expect(await db.schoolClosure.count()).toBe(1);
    expect(await db.auditLog.count({ where: { action: { startsWith: "school_closure." } } })).toBe(0);
  });
});
