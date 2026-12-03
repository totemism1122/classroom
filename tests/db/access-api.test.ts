import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminGet } from "@/app/api/admin/courses/[courseId]/access/route";
import { PUT as windowsPut } from "@/app/api/admin/courses/[courseId]/access/windows/[tab]/route";
import { DELETE as overrideDelete, POST as overridePost } from "@/app/api/admin/courses/[courseId]/access/overrides/route";
import { DELETE as manualDelete, POST as manualPost } from "@/app/api/admin/courses/[courseId]/access/manual-open/route";
import { GET as studentGet } from "@/app/api/courses/[courseId]/access/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { expectOtherTeacherForbidden, type IsolationRoute } from "./support/isolation";
import { resetDb } from "./support/reset";

// 이슈 #143 / ADR 0024 6절: 시간표 API의 권한 표(소유 교사·다른 교사·학생·무세션·읽기 전용 학년도)와 요청·응답 형식.
// 시계는 2027-03-08(월) 09:30 KST로 고정한다. 세션은 그 시각에 만든다.

const NOW = new Date("2027-03-08T09:30:00+09:00");
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

type Access = {
  now: string;
  tabs: Record<string, { open: boolean; closesAt: string | null; opensAt: string | null }>;
  windows: Record<string, { weekday: number; start: string; end: string }[]>;
  overrides?: { tab: string; date: string; mode: string }[];
  manualOpens?: { tab: string; untilAt: string }[];
};

let tA: { id: string };
let tB: { id: string };
let cA: { id: string };
let cA2: { id: string };
let cB: { id: string };
let cRo: { id: string }; // A의 읽기 전용 학년도 강좌
let sessionA: string;
let sessionB: string;
let studentSessionA: string;
let studentSessionB: string;

const base = (courseId: string) => `/api/admin/courses/${courseId}/access`;
const WINDOWS_BODY = { windows: [{ weekday: 1, start: "09:00", end: "10:00" }] };

beforeAll(async () => {
  await resetDb();
  tA = await makeTeacher({ role: "owner" });
  tB = await makeTeacher({ role: "teacher" });
  const year = await makeSchoolYear({ year: 2091 });
  const oldYear = await makeSchoolYear({ year: 2090, readOnly: true });
  cA = await makeCourse({ teacher: tA, year });
  cA2 = await makeCourse({ teacher: tA, year });
  cB = await makeCourse({ teacher: tB, year });
  cRo = await makeCourse({ teacher: tA, year: oldYear });
  const sA = await makeStudent({ course: cA });
  const sB = await makeStudent({ course: cB });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sessionA = (await createSession({ teacherId: tA.id })).token;
  sessionB = (await createSession({ teacherId: tB.id })).token;
  studentSessionA = (await createSession({ studentId: sA.id })).token;
  studentSessionB = (await createSession({ studentId: sB.id })).token;
});
afterAll(async () => {
  vi.useRealTimers();
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  vi.setSystemTime(NOW);
  await db.manualOpen.deleteMany();
  await db.accessOverride.deleteMany();
  await db.accessWindow.deleteMany();
  await db.auditLog.deleteMany({ where: { action: { startsWith: "access." } } });
});
afterEach(() => {
  cookie.token = undefined;
});

const putWindows = (courseId: string, tab: string, as: string | undefined, body: unknown = WINDOWS_BODY) =>
  call(windowsPut, "PUT", `${base(courseId)}/windows/${tab}`, { as, params: { courseId, tab }, body });
const postOverride = (courseId: string, as: string | undefined, body: unknown) =>
  call(overridePost, "POST", `${base(courseId)}/overrides`, { as, params: { courseId }, body });
const deleteOverride = (courseId: string, as: string | undefined, query: string) =>
  call(overrideDelete, "DELETE", `${base(courseId)}/overrides`, { as, params: { courseId }, query });
const postManual = (courseId: string, as: string | undefined, body: unknown) =>
  call(manualPost, "POST", `${base(courseId)}/manual-open`, { as, params: { courseId }, body });
const deleteManual = (courseId: string, as: string | undefined, query: string) =>
  call(manualDelete, "DELETE", `${base(courseId)}/manual-open`, { as, params: { courseId }, query });

describe("권한 표", () => {
  it("다른 교사는 모든 시간표 라우트가 403이고 DB가 바뀌지 않는다(소유 교사는 403이 아님)", async () => {
    const routes: IsolationRoute[] = [
      { name: "GET access", handler: adminGet, method: "GET", path: base(cA.id), params: { courseId: cA.id } },
      { name: "PUT windows", handler: windowsPut, method: "PUT", path: `${base(cA.id)}/windows/assessment`, params: { courseId: cA.id, tab: "assessment" }, body: WINDOWS_BODY },
      { name: "POST overrides", handler: overridePost, method: "POST", path: `${base(cA.id)}/overrides`, params: { courseId: cA.id }, body: { tab: "assessment", date: "2027-03-15", mode: "closed" } },
      { name: "DELETE overrides", handler: overrideDelete, method: "DELETE", path: `${base(cA.id)}/overrides`, params: { courseId: cA.id }, query: "?tab=assessment&date=2027-03-15" },
      { name: "POST manual-open", handler: manualPost, method: "POST", path: `${base(cA.id)}/manual-open`, params: { courseId: cA.id }, body: { tab: "assessment", minutes: 30 } },
      { name: "DELETE manual-open", handler: manualDelete, method: "DELETE", path: `${base(cA.id)}/manual-open`, params: { courseId: cA.id }, query: "?tab=assessment" },
    ];
    await expectOtherTeacherForbidden(routes, { call, session: sessionB, teacherId: tB.id, ownerSession: sessionA });
  });

  it("owner도 다른 교사의 강좌 시간표는 403이다", async () => {
    expect((await call(adminGet, "GET", base(cB.id), { as: sessionA, params: { courseId: cB.id } })).status).toBe(403);
    expect((await putWindows(cB.id, "assessment", sessionA)).status).toBe(403);
    expect(await db.accessWindow.count({ where: { courseId: cB.id } })).toBe(0);
  });

  it("무세션 401, 학생 세션은 교사 라우트 403", async () => {
    for (const as of [undefined, studentSessionA]) {
      const expected = as === undefined ? 401 : 403;
      expect((await call(adminGet, "GET", base(cA.id), { as, params: { courseId: cA.id } })).status).toBe(expected);
      expect((await putWindows(cA.id, "assessment", as)).status).toBe(expected);
      expect((await postOverride(cA.id, as, { tab: "assessment", date: "2027-03-15", mode: "closed" })).status).toBe(expected);
      expect((await postManual(cA.id, as, { tab: "assessment", minutes: 10 })).status).toBe(expected);
    }
    expect(await db.accessWindow.count()).toBe(0);
  });

  it("학생 GET: 무세션 401, 교사 세션 403, 다른 강좌 학생 403, 본인 강좌만 200", async () => {
    const get = (courseId: string, as?: string) => call(studentGet, "GET", `/api/courses/${courseId}/access`, { as, params: { courseId } });
    expect((await get(cA.id)).status).toBe(401);
    expect((await get(cA.id, sessionA)).status).toBe(403);
    expect((await get(cA.id, studentSessionB)).status).toBe(403);
    expect((await get(cA2.id, studentSessionA)).status).toBe(403);
    expect((await get(cA.id, studentSessionA)).status).toBe(200);
  });

  it("읽기 전용 학년도: 읽기는 200, 모든 쓰기는 409 read_only이고 DB·감사 기록이 바뀌지 않는다", async () => {
    expect((await call(adminGet, "GET", base(cRo.id), { as: sessionA, params: { courseId: cRo.id } })).status).toBe(200);
    const results = [
      await putWindows(cRo.id, "assessment", sessionA),
      await postOverride(cRo.id, sessionA, { tab: "assessment", date: "2027-03-15", mode: "closed" }),
      await deleteOverride(cRo.id, sessionA, "?tab=assessment&date=2027-03-15"),
      await postManual(cRo.id, sessionA, { tab: "assessment", minutes: 10 }),
      await deleteManual(cRo.id, sessionA, "?tab=assessment"),
    ];
    for (const res of results) {
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("read_only");
    }
    expect(await db.accessWindow.count({ where: { courseId: cRo.id } })).toBe(0);
    expect(await db.manualOpen.count({ where: { courseId: cRo.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { courseId: cRo.id, action: { startsWith: "access." } } })).toBe(0);
  });
});

describe("같은 출처 검사", () => {
  it("다른 출처·cross-site 요청은 소유 교사 세션이어도 쓰기 라우트 전부 403이고 DB가 바뀌지 않는다", async () => {
    await postManual(cA.id, sessionA, { tab: "ai", minutes: 10 });
    await postOverride(cA.id, sessionA, { tab: "ai", date: "2027-03-15", mode: "closed" });
    await putWindows(cA.id, "ai", sessionA);
    const before = { windows: await db.accessWindow.count(), overrides: await db.accessOverride.count(), manual: await db.manualOpen.count() };
    const variants: { origin?: string; headers?: Record<string, string> }[] = [{ origin: "https://evil.example" }, { headers: { "sec-fetch-site": "cross-site" } }];
    for (const v of variants) {
      const calls = [
        call(windowsPut, "PUT", `${base(cA.id)}/windows/ai`, { as: sessionA, params: { courseId: cA.id, tab: "ai" }, body: { windows: [] }, ...v }),
        call(overridePost, "POST", `${base(cA.id)}/overrides`, { as: sessionA, params: { courseId: cA.id }, body: { tab: "ai", date: "2027-03-16", mode: "open" }, ...v }),
        call(overrideDelete, "DELETE", `${base(cA.id)}/overrides`, { as: sessionA, params: { courseId: cA.id }, query: "?tab=ai&date=2027-03-15", ...v }),
        call(manualPost, "POST", `${base(cA.id)}/manual-open`, { as: sessionA, params: { courseId: cA.id }, body: { tab: "ai", minutes: 5 }, ...v }),
        call(manualDelete, "DELETE", `${base(cA.id)}/manual-open`, { as: sessionA, params: { courseId: cA.id }, query: "?tab=ai", ...v }),
      ];
      for (const res of await Promise.all(calls)) {
        expect(res.status, JSON.stringify(v)).toBe(403);
        expect(await errorCode(res)).toBe("forbidden");
      }
    }
    expect({ windows: await db.accessWindow.count(), overrides: await db.accessOverride.count(), manual: await db.manualOpen.count() }).toEqual(before);
  });
});

describe("시간표 쓰기·읽기", () => {
  it("PUT windows는 그 탭의 시간표를 통째로 바꾸고 다른 탭·강좌는 건드리지 않는다", async () => {
    await putWindows(cA2.id, "assessment", sessionA);
    await putWindows(cA.id, "portfolio", sessionA);
    const first = await putWindows(cA.id, "assessment", sessionA, { windows: [{ weekday: 3, start: "13:00", end: "14:00" }, { weekday: 1, start: "09:00", end: "10:00" }] });
    expect(first.status).toBe(200);
    const second = await putWindows(cA.id, "assessment", sessionA, { windows: [{ weekday: 2, start: "08:30", end: "09:15" }] });
    const body = await json<Access>(second);
    expect(body.windows.assessment).toEqual([{ weekday: 2, start: "08:30", end: "09:15" }]);
    expect(body.windows.portfolio).toEqual([{ weekday: 1, start: "09:00", end: "10:00" }]);
    expect(await db.accessWindow.count({ where: { courseId: cA2.id } })).toBe(1);
    const cleared = await json<Access>(await putWindows(cA.id, "assessment", sessionA, { windows: [] }));
    expect(cleared.windows.assessment).toEqual([]);
    expect(cleared.tabs.assessment.open).toBe(true); // 시간표 없는 탭은 항상 열림
  });

  it("잘못된 본문은 400이고 기존 시간표를 지우지 않는다", async () => {
    await putWindows(cA.id, "assessment", sessionA);
    const bad: unknown[] = [
      {},
      { windows: "x" },
      { windows: [{ weekday: 7, start: "09:00", end: "10:00" }] },
      { windows: [{ weekday: 1, start: "9:00", end: "10:00" }] },
      { windows: [{ weekday: 1, start: "09:00", end: "24:00" }] },
      { windows: [{ weekday: 1, start: "10:00", end: "10:00" }] },
      { windows: [{ weekday: 1, start: "22:00", end: "01:00" }] }, // 자정을 넘는 구간은 없다
      { windows: [{ weekday: 1, start: "09:00", end: "10:00" }, { weekday: 1, start: "09:00", end: "11:00" }] },
      { windows: [{ weekday: 1, start: "09:00", end: "10:00", extra: 1 }] },
      { windows: Array.from({ length: 51 }, (_, i) => ({ weekday: i % 7, start: "09:00", end: `${String(10 + (i % 10)).padStart(2, "0")}:00` })) },
      { windows: [], other: 1 },
    ];
    for (const body of bad) {
      const res = await putWindows(cA.id, "assessment", sessionA, body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(await errorCode(res)).toBe("invalid_request");
    }
    expect(await db.accessWindow.count({ where: { courseId: cA.id } })).toBe(1);
    expect((await putWindows(cA.id, "homework", sessionA)).status).toBe(404);
  });

  it("같은 요일의 구간 여러 개와 겹치는 구간을 받는다", async () => {
    const res = await putWindows(cA.id, "assessment", sessionA, {
      windows: [{ weekday: 1, start: "09:00", end: "10:00" }, { weekday: 1, start: "11:00", end: "12:00" }, { weekday: 1, start: "09:30", end: "10:30" }],
    });
    expect(res.status).toBe(200);
    expect((await json<Access>(res)).windows.assessment.map((w) => w.start)).toEqual(["09:00", "09:30", "11:00"]);
  });

  it("날짜 예외: 만들기·덮어쓰기·지우기, 형식 오류 400, 없는 것을 지워도 성공(감사 기록 없음)", async () => {
    const created = await json<Access>(await postOverride(cA.id, sessionA, { tab: "assessment", date: "2027-03-15", mode: "closed" }));
    expect(created.overrides).toEqual([{ tab: "assessment", date: "2027-03-15", mode: "closed" }]);
    const replaced = await json<Access>(await postOverride(cA.id, sessionA, { tab: "assessment", date: "2027-03-15", mode: "open" }));
    expect(replaced.overrides).toEqual([{ tab: "assessment", date: "2027-03-15", mode: "open" }]);
    expect(await db.accessOverride.count({ where: { courseId: cA.id } })).toBe(1);
    for (const body of [{ tab: "x", date: "2027-03-15", mode: "open" }, { tab: "ai", date: "2027-02-30", mode: "open" }, { tab: "ai", date: "2027-03-15", mode: "maybe" }, { tab: "ai", date: "2027-03-15", mode: "open", extra: 1 }]) {
      expect((await postOverride(cA.id, sessionA, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await deleteOverride(cA.id, sessionA, "?tab=assessment")).status).toBe(400);
    const cleared = await json<Access>(await deleteOverride(cA.id, sessionA, "?tab=assessment&date=2027-03-15"));
    expect(cleared.overrides).toEqual([]);
    const auditBefore = await db.auditLog.count({ where: { courseId: cA.id, action: "access.override" } });
    expect((await deleteOverride(cA.id, sessionA, "?tab=assessment&date=2027-03-15")).status).toBe(200);
    expect(await db.auditLog.count({ where: { courseId: cA.id, action: "access.override" } })).toBe(auditBefore);
  });

  it("교사 GET은 오늘 이전의 날짜 예외를 돌려주지 않는다", async () => {
    await postOverride(cA.id, sessionA, { tab: "ai", date: "2027-03-07", mode: "closed" });
    await postOverride(cA.id, sessionA, { tab: "ai", date: "2027-03-08", mode: "closed" });
    const body = await json<Access>(await call(adminGet, "GET", base(cA.id), { as: sessionA, params: { courseId: cA.id } }));
    expect(body.overrides!.map((o) => o.date)).toEqual(["2027-03-08"]);
  });

  it("수동 열기: N분 뒤까지 열고 다시 누르면 덮어쓰며, 끝내면 닫힌다", async () => {
    await putWindows(cA.id, "assessment", sessionA, { windows: [{ weekday: 2, start: "09:00", end: "10:00" }] }); // 월요일 지금은 시간표 밖
    const before = await json<Access>(await call(adminGet, "GET", base(cA.id), { as: sessionA, params: { courseId: cA.id } }));
    expect(before.tabs.assessment.open).toBe(false);
    const opened = await json<Access>(await postManual(cA.id, sessionA, { tab: "assessment", minutes: 30 }));
    expect(opened.tabs.assessment).toMatchObject({ open: true, closesAt: "2027-03-08T01:00:00.000Z" }); // 10:00 KST
    expect(opened.manualOpens).toEqual([{ tab: "assessment", untilAt: "2027-03-08T01:00:00.000Z" }]);
    const extended = await json<Access>(await postManual(cA.id, sessionA, { tab: "assessment", minutes: 60 }));
    expect(extended.manualOpens).toEqual([{ tab: "assessment", untilAt: "2027-03-08T01:30:00.000Z" }]);
    expect(await db.manualOpen.count({ where: { courseId: cA.id } })).toBe(1);
    for (const body of [{ tab: "assessment", minutes: 0 }, { tab: "assessment", minutes: 1441 }, { tab: "assessment", minutes: 1.5 }, { tab: "assessment" }, { tab: "x", minutes: 5 }]) {
      expect((await postManual(cA.id, sessionA, body)).status, JSON.stringify(body)).toBe(400);
    }
    const ended = await json<Access>(await deleteManual(cA.id, sessionA, "?tab=assessment"));
    expect(ended.manualOpens).toEqual([]);
    expect(ended.tabs.assessment.open).toBe(false);
    expect((await deleteManual(cA.id, sessionA, "")).status).toBe(400);
  });

  it("만료된 수동 열기는 교사 GET 목록에 나오지 않는다", async () => {
    await db.manualOpen.create({ data: { courseId: cA.id, tab: "ai", untilAt: new Date(NOW.getTime() - 1000), createdAt: new Date(NOW.getTime() - 60_000) } });
    const body = await json<Access>(await call(adminGet, "GET", base(cA.id), { as: sessionA, params: { courseId: cA.id } }));
    expect(body.manualOpens).toEqual([]);
  });

  it("쓰기마다 강좌를 달아 감사 기록을 남기고 meta에는 탭·날짜·개수뿐이다", async () => {
    await putWindows(cA.id, "assessment", sessionA);
    await postOverride(cA.id, sessionA, { tab: "assessment", date: "2027-03-15", mode: "closed" });
    await postManual(cA.id, sessionA, { tab: "ai", minutes: 20 });
    const rows = await db.auditLog.findMany({ where: { courseId: cA.id, action: { startsWith: "access." } }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.action, r.actorType, r.actorId, r.target])).toEqual([
      ["access.windows", "teacher", tA.id, "assessment"],
      ["access.override", "teacher", tA.id, "assessment"],
      ["access.manual_open", "teacher", tA.id, "ai"],
    ]);
    expect(rows[0].meta).toEqual({ tab: "assessment", count: 1 });
    expect(rows[1].meta).toEqual({ tab: "assessment", date: "2027-03-15", mode: "closed" });
    expect(rows[2].meta).toEqual({ tab: "ai", minutes: 20 });
  });
});

describe("학생 GET courses/:courseId/access", () => {
  it("탭별 지금 열림 여부·다음 경계 시각과 시간표 요약을 돌려준다(시간 밖에도 읽는다)", async () => {
    await putWindows(cA.id, "assessment", sessionA, { windows: [{ weekday: 1, start: "09:00", end: "10:00" }, { weekday: 3, start: "09:00", end: "10:00" }] });
    const get = () => call(studentGet, "GET", `/api/courses/${cA.id}/access`, { as: studentSessionA, params: { courseId: cA.id } });
    const open = await get();
    expect(open.status).toBe(200);
    expect(open.headers.get("cache-control")).toBe("no-store");
    const body = await json<Access>(open);
    expect(body.now).toBe(NOW.toISOString());
    expect(body.tabs.assessment).toEqual({ open: true, closesAt: "2027-03-08T01:00:00.000Z", opensAt: null });
    expect(body.tabs.materials).toEqual({ open: true, closesAt: null, opensAt: null });
    expect(body.windows.assessment).toEqual([{ weekday: 1, start: "09:00", end: "10:00" }, { weekday: 3, start: "09:00", end: "10:00" }]);
    expect(body).not.toHaveProperty("overrides");
    vi.setSystemTime(new Date("2027-03-08T10:00:00+09:00"));
    const closed = await json<Access>(await get());
    expect(closed.tabs.assessment).toEqual({ open: false, closesAt: null, opensAt: "2027-03-10T00:00:00.000Z" }); // 수 09:00 KST
  });

  it("다른 강좌의 시간표는 응답에 섞이지 않는다", async () => {
    await putWindows(cA2.id, "assessment", sessionA);
    const body = await json<Access>(await call(studentGet, "GET", `/api/courses/${cA.id}/access`, { as: studentSessionA, params: { courseId: cA.id } }));
    expect(body.windows.assessment).toEqual([]);
    expect(body.tabs.assessment.open).toBe(true);
  });
});
