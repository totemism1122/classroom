import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as auditGet } from "@/app/api/admin/audit/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeTeacher } from "./support/builders";
import { resetDb } from "./support/reset";

// 감사 기록 조회 범위(ADR 0023 1·2절, 보안 점검표 7절 [4]).
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", () => ({ readSessionToken: async () => cookie.token }));

const call = routeCaller((token) => (cookie.token = token));

type Item = { id: string; createdAt: string; actorType: string; actorLabel: string | null; courseId: string | null; action: string; target: string | null; meta: unknown };
type Page = { items: Item[]; nextCursor: string | null };

let owner: Awaited<ReturnType<typeof makeTeacher>>;
let teacher: Awaited<ReturnType<typeof makeTeacher>>;
let courseO: { id: string };
let courseT: { id: string };
let courseDeleted: string;
let tokenOwner: string;
let tokenTeacher: string;
let studentO: { id: string };

const ago = (ms: number) => new Date(Date.now() - ms);
const row = (action: string, extra: Partial<{ actorType: "student" | "teacher" | "system"; actorId: string | null; courseId: string | null; createdAt: Date; target: string; meta: object }> = {}) =>
  db.auditLog.create({ data: { actorType: "system", actorId: null, courseId: null, action, ...extra } });

beforeAll(async () => {
  await resetDb();
  owner = await makeTeacher({ role: "owner", email: "owner@example.test" });
  teacher = await makeTeacher({ role: "teacher", email: "teacher@example.test" });
  const year = await makeSchoolYear();
  courseO = await makeCourse({ teacher: owner, year });
  courseT = await makeCourse({ teacher, year });
  courseDeleted = crypto.randomUUID();
  studentO = await makeStudent({ course: courseO, number: 7, name: "가학생" });
  tokenOwner = (await createSession({ teacherId: owner.id })).token;
  tokenTeacher = (await createSession({ teacherId: teacher.id })).token;

  await row("course.update", { actorType: "teacher", actorId: owner.id, courseId: courseO.id, createdAt: ago(1000) });
  await row("student.code_reissue", { actorType: "teacher", actorId: owner.id, courseId: courseO.id, target: "student:7", createdAt: ago(2000) });
  await row("sheet.submit", { actorType: "student", actorId: studentO.id, courseId: courseO.id, createdAt: ago(3000) });
  await row("course.update", { actorType: "teacher", actorId: teacher.id, courseId: courseT.id, createdAt: ago(1500) });
  await row("course.delete", { actorType: "teacher", actorId: teacher.id, courseId: courseDeleted, createdAt: ago(1600) });
  await row("teacher.login", { actorType: "teacher", actorId: owner.id, createdAt: ago(4000) });
  await row("teacher.login", { actorType: "teacher", actorId: teacher.id, createdAt: ago(4500) });
  await row("teacher.reset", { actorType: "teacher", actorId: owner.id, target: `teacher:${teacher.id}`, createdAt: ago(5000) });
  await row("student.login.locked", { createdAt: ago(6000), meta: { scope: "ip" } });
});
afterAll(async () => {
  await db.$disconnect();
});

const get = (as: string | undefined, query = "") => call(auditGet, "GET", "/api/admin/audit", { as, query });
const page = async (as: string | undefined, query = "") => json<Page>(await get(as, query));
const actions = (p: Page) => p.items.map((i) => `${i.action}`);

describe("GET /api/admin/audit 범위", () => {
  it("무세션 401, 학생 세션 403", async () => {
    expect((await get(undefined)).status).toBe(401);
    const student = (await createSession({ studentId: studentO.id })).token;
    expect((await get(student)).status).toBe(403);
  });

  it("scope=courses(기본)는 내 강좌 기록만: 다른 교사 강좌·지운 강좌·강좌 없는 기록이 없다", async () => {
    const p = await page(tokenTeacher);
    expect(p.items.map((i) => i.courseId)).toEqual([courseT.id]);
    const o = await page(tokenOwner);
    expect(o.items.every((i) => i.courseId === courseO.id)).toBe(true);
    expect(actions(o)).toEqual(["course.update", "student.code_reissue", "sheet.submit"]);
    expect(JSON.stringify([p, o])).not.toContain(courseDeleted);
  });

  it("교사 B가 A의 강좌를 courseId로 요청하면 403, 없는 강좌·형식 오류도 같은 403", async () => {
    for (const id of [courseO.id, courseDeleted, "not-a-uuid"]) {
      const res = await get(tokenTeacher, `?courseId=${id}`);
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("forbidden");
    }
    expect((await page(tokenTeacher, `?courseId=${courseT.id}`)).items).toHaveLength(1);
    // owner도 남의 강좌는 403
    expect((await get(tokenOwner, `?courseId=${courseT.id}`)).status).toBe(403);
  });

  it("scope=account는 본인이 한 강좌 없는 기록만(다른 교사의 로그인·owner가 대상으로 한 기록 제외)", async () => {
    const t = await page(tokenTeacher, "?scope=account");
    expect(t.items.map((i) => [i.action, i.actorLabel])).toEqual([["teacher.login", "나"]]);
    const o = await page(tokenOwner, "?scope=account");
    expect(actions(o)).toEqual(["teacher.login", "teacher.reset"]);
  });

  it("scope=system: 교사는 403(형식이 틀려도 403), owner는 강좌 없는 기록 전부, 다른 교사 강좌 기록은 없다", async () => {
    expect((await get(tokenTeacher, "?scope=system")).status).toBe(403);
    expect((await get(tokenTeacher, "?scope=system&limit=zzz&from=x")).status).toBe(403);
    const o = await page(tokenOwner, "?scope=system");
    expect(actions(o)).toEqual(["teacher.login", "teacher.login", "teacher.reset", "student.login.locked"]);
    expect(o.items.every((i) => i.courseId === null)).toBe(true);
    const labels = o.items.map((i) => i.actorLabel);
    expect(labels).toEqual(["나", teacher.email, "나", "시스템"]);
  });

  it("scope=system에서도 남의 강좌 학생의 이름은 채우지 않는다(actorLabel null)", async () => {
    const other = await makeStudent({ course: courseT, number: 3, name: "나학생" });
    const added = await row("scope.other_student", { actorType: "student", actorId: other.id });
    const p = await page(tokenOwner, "?scope=system&action=scope.");
    expect(p.items.map((i) => [i.id, i.actorLabel])).toEqual([[added.id, null]]);
    expect(JSON.stringify(p)).not.toContain("나학생");
    await db.auditLog.delete({ where: { id: added.id } });
  });

  it("scope=account에는 나를 대상으로 한 시스템 기록(teacher.login.trust_cap)이 없다", async () => {
    const added = await row("teacher.login.trust_cap", { target: teacher.id });
    expect(actions(await page(tokenTeacher, "?scope=account"))).toEqual(["teacher.login"]);
    await db.auditLog.delete({ where: { id: added.id } });
  });

  it("scope를 두 번 보내면: system이 섞인 교사는 403, owner는 400", async () => {
    expect((await get(tokenTeacher, "?scope=courses&scope=system")).status).toBe(403);
    const res = await get(tokenOwner, "?scope=courses&scope=system");
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_request");
  });

  it("actorLabel: 학생은 지금 번호·이름, 본인 교사는 나, 시스템 행위자는 시스템", async () => {
    const o = await page(tokenOwner);
    expect(o.items.map((i) => i.actorLabel)).toEqual(["나", "나", "7번 가학생"]);
  });

  it("조회는 감사 기록을 남기지 않는다", async () => {
    const before = await db.auditLog.count();
    await get(tokenOwner);
    await get(tokenOwner, "?scope=system");
    expect(await db.auditLog.count()).toBe(before);
  });
});

describe("GET /api/admin/audit 필터·페이지", () => {
  it("action은 접두사 일치", async () => {
    expect(actions(await page(tokenOwner, "?action=student."))).toEqual(["student.code_reissue"]);
    expect(actions(await page(tokenOwner, "?scope=system&action=student.login"))).toEqual(["student.login.locked"]);
    expect((await page(tokenOwner, "?action=student_")).items).toEqual([]); // _는 와일드카드가 아니다
    const under = await row("under_score.x", { createdAt: ago(100) });
    expect((await page(tokenOwner, "?scope=system&action=under_score.")).items.map((i) => i.id)).toEqual([under.id]); // 실제 _는 일치한다
    await db.auditLog.delete({ where: { id: under.id } });
  });

  it("from·to는 서울 날짜(to는 그날 끝까지)", async () => {
    const at = await db.auditLog.create({ data: { actorType: "system", actorId: null, action: "range.test", createdAt: new Date("2031-03-05T14:59:59.999Z") } }); // 서울 3/5 23:59:59
    const next = await db.auditLog.create({ data: { actorType: "system", actorId: null, action: "range.test", createdAt: new Date("2031-03-05T15:00:00.000Z") } }); // 서울 3/6 00:00
    const day5 = await page(tokenOwner, "?scope=system&action=range.&from=2031-03-05&to=2031-03-05");
    expect(day5.items.map((i) => i.id)).toEqual([at.id]);
    const from6 = await page(tokenOwner, "?scope=system&action=range.&from=2031-03-06");
    expect(from6.items.map((i) => i.id)).toEqual([next.id]);
    await db.auditLog.deleteMany({ where: { action: "range.test" } });
  });

  it("키셋 페이지: 겹치거나 빠지는 행이 없고, 같은 시각이어도 id로 순서가 정해진다", async () => {
    const same = new Date("2032-01-01T00:00:00.000Z");
    for (let i = 0; i < 5; i++) await row("page.test", { createdAt: same });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p: Page = await page(tokenOwner, `?scope=system&action=page.&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    const all = await db.auditLog.findMany({ where: { action: "page.test" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    expect(seen).toEqual(all.map((r) => r.id));
    await db.auditLog.deleteMany({ where: { action: "page.test" } });
  });

  it("cursor를 바꿔도 범위를 넘지 못한다", async () => {
    const forged = Buffer.from(JSON.stringify({ t: new Date().toISOString(), id: courseT.id })).toString("base64url");
    const p = await page(tokenTeacher, `?cursor=${forged}`);
    expect(p.items.every((i) => i.courseId === courseT.id)).toBe(true);
  });

  it("limit 기본 50, 최대 100", async () => {
    await db.auditLog.createMany({ data: Array.from({ length: 105 }, () => ({ actorType: "system" as const, action: "bulk.test" })) });
    expect((await page(tokenOwner, "?scope=system&action=bulk.")).items).toHaveLength(50);
    expect((await page(tokenOwner, "?scope=system&action=bulk.&limit=100")).items).toHaveLength(100);
    expect((await get(tokenOwner, "?limit=101")).status).toBe(400);
    await db.auditLog.deleteMany({ where: { action: "bulk.test" } });
  });
});

describe("GET /api/admin/audit 400 표", () => {
  const bad = [
    "?scope=all",
    "?scope=",
    "?scope=account&courseId=" + "11111111-1111-4111-8111-111111111111",
    "?action=Sheet.",
    "?action=a b",
    "?action=sheet%25",
    "?action=sheet%5C",
    `?action=${"a".repeat(65)}`,
    "?from=2026-13-01",
    "?from=2026-02-30",
    "?to=20260101",
    "?from=2026-05-02&to=2026-05-01",
    "?cursor=zzz",
    "?cursor=" + Buffer.from('{"t":"nope","id":"x"}').toString("base64url"),
    "?limit=0",
    "?limit=-1",
    "?limit=1.5",
    "?limit=abc",
    "?scope=courses&scope=account",
  ];
  it.each(bad)("%s -> 400 invalid_request", async (query) => {
    const res = await get(tokenOwner, query);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_request");
  });

  it("courseId 범위 검사(403)는 형식 검사(400) 뒤다", async () => {
    expect((await get(tokenTeacher, `?courseId=${courseO.id}&limit=0`)).status).toBe(400);
    expect((await get(tokenTeacher, `?courseId=${courseO.id}`)).status).toBe(403);
  });
});
