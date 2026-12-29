import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE as yearDelete, PATCH as yearPatch } from "@/app/api/admin/school-years/[id]/route";
import { POST as yearCreate } from "@/app/api/admin/school-years/route";
import { db } from "@/lib/db";
import { toDateColumn } from "@/lib/time";
import { getBudgetSnapshot } from "@/modules/ai/budget";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { resetDb } from "./support/reset";

// 이슈 #226: 학년도 날짜 고치기(미리보기→확정)와 빈 학년도 지우기. owner만.
const NOW = new Date("2094-12-02T03:00:00Z"); // 2094-12-02(목) 12:00 KST. 12월 수업일(2~31, 월~금)은 22일
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

let ownerId: string;
let sOwner: string;
let sTeacher: string;
let sStudent: string;
let courseYearId: string;
let year: { id: string };

const path = (id: string) => `/api/admin/school-years/${id}`;
const patch = (id: string, body: unknown, mode?: string, as: string | undefined = sOwner) =>
  call(yearPatch, "PATCH", `${path(id)}${mode ? `?mode=${mode}` : ""}`, { as, params: { id }, body });
const remove = (id: string, as: string | undefined = sOwner) => call(yearDelete, "DELETE", path(id), { as, params: { id } });
const dates = async (id: string) => {
  const row = await db.schoolYear.findUniqueOrThrow({ where: { id } });
  return [row.startsOn.toISOString().slice(0, 10), row.endsOn.toISOString().slice(0, 10)];
};

beforeAll(async () => {
  await resetDb();
  const owner = await makeTeacher({ role: "owner" });
  const teacher = await makeTeacher({ role: "teacher" });
  ownerId = owner.id;
  const courseYear = await makeSchoolYear({ year: 2090 });
  courseYearId = courseYear.id;
  const student = await makeStudent({ course: await makeCourse({ teacher, year: courseYear }) });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sOwner = (await createSession({ teacherId: owner.id })).token;
  sTeacher = (await createSession({ teacherId: teacher.id })).token;
  sStudent = (await createSession({ studentId: student.id })).token;
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  vi.setSystemTime(NOW);
  await db.schoolYear.deleteMany({ where: { id: { not: courseYearId } } });
  await db.auditLog.deleteMany({ where: { action: { startsWith: "school_year." } } });
  year = await makeSchoolYear({ year: 2094 }); // 2094-03-02 ~ 2095-02-28
});
afterEach(() => {
  cookie.token = undefined;
});

describe("날짜 고치기", () => {
  const NEXT = { startsOn: "2094-03-05", endsOn: "2094-12-10" };

  it("owner만: teacher 403, 학생·무세션은 거절하고 바뀌지 않는다", async () => {
    expect((await patch(year.id, NEXT, "apply", sTeacher)).status).toBe(403);
    expect((await patch(year.id, NEXT, "apply", sStudent)).status).toBe(403);
    expect((await call(yearPatch, "PATCH", `${path(year.id)}?mode=apply`, { params: { id: year.id }, body: NEXT })).status).toBe(401);
    expect(await dates(year.id)).toEqual(["2094-03-02", "2095-02-28"]);
  });

  it("미리보기는 바뀔 남은 수업일과 하루 상한을 돌려주고 아무것도 쓰지 않는다", async () => {
    const res = await patch(year.id, NEXT, "preview");
    expect(res.status).toBe(200);
    const { preview } = await json<{ preview: { before: { remainingSchoolDays: number; todayCapUsd: number }; after: { remainingSchoolDays: number; todayCapUsd: number } } }>(res);
    expect(preview.before).toEqual({ remainingSchoolDays: 22, todayCapUsd: 90 / 22 });
    expect(preview.after).toEqual({ remainingSchoolDays: 7, todayCapUsd: 90 / 7 });
    expect(await dates(year.id)).toEqual(["2094-03-02", "2095-02-28"]);
    expect(await db.auditLog.count({ where: { action: "school_year.update" } })).toBe(0);
  });

  it("확정하면 날짜가 바뀌고 작업 기록이 남는다", async () => {
    const res = await patch(year.id, NEXT, "apply");
    expect(res.status).toBe(200);
    expect((await json<{ schoolYear: unknown }>(res)).schoolYear).toMatchObject({ id: year.id, ...NEXT });
    expect(await dates(year.id)).toEqual([NEXT.startsOn, NEXT.endsOn]);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "school_year.update" } });
    expect(log).toMatchObject({ actorId: ownerId, target: year.id, meta: { year: 2094, ...NEXT } });
  });

  it.each(["preview", "apply"])("형식·순서·겹침·mode를 검사한다 (%s)", async (mode) => {
    for (const body of [
      { startsOn: "2094-03-05", endsOn: "2094-02-30" },
      { startsOn: "2094/03/05", endsOn: "2094-12-10" },
      { startsOn: "2094-12-10", endsOn: "2094-03-05" },
      { startsOn: "2094-03-05", endsOn: "2094-03-05" },
      { startsOn: "2094-03-05" },
      { ...NEXT, readOnly: true },
      { ...NEXT, year: 2095 },
    ]) {
      expect((await patch(year.id, body, mode)).status, JSON.stringify(body)).toBe(400);
    }
    // 2090학년도(2090-03-02~2091-02-28)와 하루라도 겹치면 거절, 바로 다음 날부터는 된다
    const overlap = await patch(year.id, { startsOn: "2091-02-28", endsOn: "2095-02-28" }, mode);
    expect(overlap.status).toBe(409);
    expect(await errorCode(overlap)).toBe("overlap");
    expect((await patch(year.id, { startsOn: "2091-03-01", endsOn: "2095-02-28" }, "preview")).status).toBe(200);
    expect(await dates(year.id)).toEqual(["2094-03-02", "2095-02-28"]);
  });

  it("새 종료일이 다음 학년도 시작일과 같은 날이면 겹침, 전날까지는 된다", async () => {
    await makeSchoolYear({ year: 2095 }); // 2095-03-02 ~
    const same = await patch(year.id, { startsOn: "2094-03-02", endsOn: "2095-03-02" }, "preview");
    expect(await errorCode(same)).toBe("overlap");
    expect((await patch(year.id, { startsOn: "2094-03-02", endsOn: "2095-03-01" }, "preview")).status).toBe(200);
  });

  it("사용액이 있을 때 미리 본 값과 저장한 뒤의 값이 같다", async () => {
    await db.aiUsageDaily.create({ data: { onDate: toDateColumn("2094-12-01"), costUsd: "10", requestCount: 5 } });
    await db.aiUsageDaily.create({ data: { onDate: toDateColumn("2094-12-02"), costUsd: "1.5", requestCount: 3 } });
    const { preview } = await json<{ preview: { after: { remainingSchoolDays: number; todayCapUsd: number } } }>(await patch(year.id, NEXT, "preview"));
    expect(preview.after).toEqual({ remainingSchoolDays: 7, todayCapUsd: 80 / 7 });
    expect((await patch(year.id, NEXT, "apply")).status).toBe(200);
    const { remainingSchoolDays, todayCapUsd } = await getBudgetSnapshot(NOW);
    expect({ remainingSchoolDays, todayCapUsd }).toEqual(preview.after);
    await db.aiUsageDaily.deleteMany();
  });

  it("mode 없이 날짜를 보내면 400, 없는 학년도는 404, 읽기 전용은 409", async () => {
    expect((await patch(year.id, NEXT)).status).toBe(400);
    expect((await patch(year.id, NEXT, "x")).status).toBe(400);
    expect((await patch("44444444-4444-4444-8444-444444444444", NEXT, "apply")).status).toBe(404);
    await db.schoolYear.update({ where: { id: year.id }, data: { readOnly: true } });
    const res = await patch(year.id, NEXT, "apply");
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    expect(await dates(year.id)).toEqual(["2094-03-02", "2095-02-28"]);
  });

  it("휴업일이 새 기간 밖에 남으면 409", async () => {
    await db.schoolClosure.create({ data: { schoolYearId: year.id, title: "겨울방학", startsOn: new Date("2094-12-20"), endsOn: new Date("2095-01-31") } });
    const res = await patch(year.id, NEXT, "apply");
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("closures_outside");
    expect(await dates(year.id)).toEqual(["2094-03-02", "2095-02-28"]);
  });
});

describe("만들 때의 겹침", () => {
  const create = (body: { year: number; startsOn: string; endsOn: string }) =>
    call(yearCreate, "POST", "/api/admin/school-years", { as: sOwner, body });

  it("다른 학년도와 하루라도 겹치면 409 overlap, 바로 다음 날부터는 된다", async () => {
    const res = await create({ year: 2095, startsOn: "2095-02-28", endsOn: "2096-02-28" });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("overlap");
    expect(await db.schoolYear.count({ where: { year: 2095 } })).toBe(0);
    expect((await create({ year: 2095, startsOn: "2095-03-01", endsOn: "2096-02-28" })).status).toBe(201);
  });

  it("동시에 만든 두 학년도는 하나만 저장된다", async () => {
    const results = await Promise.all([
      create({ year: 2096, startsOn: "2096-03-02", endsOn: "2097-02-28" }),
      create({ year: 2097, startsOn: "2096-09-01", endsOn: "2097-08-31" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe("빈 학년도 지우기", () => {
  it("owner만 지운다. 작업 기록이 남는다", async () => {
    expect((await remove(year.id, sTeacher)).status).toBe(403);
    expect((await remove(year.id, sStudent)).status).toBe(403);
    expect((await call(yearDelete, "DELETE", path(year.id), { params: { id: year.id } })).status).toBe(401);
    expect((await remove(year.id)).status).toBe(200);
    expect(await db.schoolYear.findUnique({ where: { id: year.id } })).toBeNull();
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "school_year.delete" } });
    expect(log).toMatchObject({ actorId: ownerId, target: year.id, meta: { year: 2094 } });
    expect((await remove(year.id)).status).toBe(404);
  });

  it("강좌(남의 것 포함)가 있으면 409", async () => {
    const res = await remove(courseYearId);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("year_in_use");
    expect(await db.course.count({ where: { schoolYearId: courseYearId } })).toBe(1);
  });

  it("휴업일이 있으면 409: 딸려 지워지는 행이 없다", async () => {
    await db.schoolClosure.create({ data: { schoolYearId: year.id, title: "재량휴업", startsOn: new Date("2094-05-04"), endsOn: new Date("2094-05-04") } });
    const res = await remove(year.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("year_in_use");
    expect(await db.schoolClosure.count({ where: { schoolYearId: year.id } })).toBe(1);
  });

  it("읽기 전용 학년도는 409", async () => {
    await db.schoolYear.update({ where: { id: year.id }, data: { readOnly: true } });
    const res = await remove(year.id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
  });

  it("학년도를 가리키는 표는 강좌·휴업일뿐이다 (늘어나면 지우기 검사에 더한다)", async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`SELECT conrelid::regclass::text AS name FROM pg_constraint WHERE contype = 'f' AND confrelid = 'school_years'::regclass ORDER BY 1`;
    expect(rows.map((r) => r.name)).toEqual(["courses", "school_closures"]);
  });
});
