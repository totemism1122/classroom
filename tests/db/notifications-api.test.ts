import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as list } from "@/app/api/admin/notifications/route";
import { POST as readOne } from "@/app/api/admin/notifications/[id]/read/route";
import { POST as readAll } from "@/app/api/admin/notifications/read-all/route";
import { db } from "@/lib/db";
import { noteDuplicateSessions } from "@/modules/auth/duplicate-session";
import { createSession } from "@/modules/auth/session";
import { deleteCourse } from "@/modules/courses/courses";
import { moveStudent } from "@/modules/courses/students";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeStudent, makeTeacher } from "./support/builders";
import { resetDb } from "./support/reset";

// 이슈 #146 / ADR 0023 3절. 알림 조회·읽음 처리 API의 범위(teacherId + 강좌 소유자 또는 강좌·학생 없는 알림)와 duplicate_session 생성 조건.

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const call = routeCaller((token) => (cookie.token = token));

type Item = { id: string; kind: string; body: string; courseId: string | null; studentId: string | null; createdAt: string; readAt: string | null };
type Page = { items: Item[]; nextCursor: string | null; unreadCount: number };

let tA: { id: string };
let tB: { id: string };
let sessionA: string;
let sessionB: string;
let cA: { id: string };
let cA2: { id: string };
let cB: { id: string };
let sA: { id: string };
let sB: { id: string };

beforeAll(async () => {
  await resetDb();
  tA = await makeTeacher();
  tB = await makeTeacher();
  cA = await makeCourse({ teacher: tA });
  cA2 = await makeCourse({ teacher: tA });
  cB = await makeCourse({ teacher: tB });
  sA = await makeStudent({ course: cA });
  sB = await makeStudent({ course: cB });
  sessionA = (await createSession({ teacherId: tA.id })).token;
  sessionB = (await createSession({ teacherId: tB.id })).token;
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  await db.notification.deleteMany();
});

let tick = 0;
const make = (data: { teacherId: string; courseId?: string | null; studentId?: string | null; kind?: string; readAt?: Date | null; body?: string }) =>
  db.notification.create({
    data: {
      kind: "duplicate_session",
      body: "본문",
      ...data,
      createdAt: new Date(Date.UTC(2094, 0, 1, 0, 0, 0, 0) + ++tick * 1000),
    },
  });

const get = async (as: string | undefined, query = "") => call(list, "GET", "/api/admin/notifications", { as, query });
const page = async (as: string, query = "") => json<Page>(await get(as, query));
const read = (as: string | undefined, id: string) => call(readOne, "POST", `/api/admin/notifications/${id}/read`, { as, empty: true, params: { id } });

describe("GET /api/admin/notifications", () => {
  it("무세션 401, 학생 세션 403", async () => {
    expect((await get(undefined)).status).toBe(401);
    const student = (await createSession({ studentId: sA.id })).token;
    expect((await get(student)).status).toBe(403);
  });

  it("내 강좌의 알림과 강좌·학생 없는 내 개인 알림만 나오고, 다른 교사의 알림은 섞이지 않는다", async () => {
    const mine = await make({ teacherId: tA.id, courseId: cA.id, studentId: sA.id });
    const personal = await make({ teacherId: tA.id, kind: "ai_budget" });
    await make({ teacherId: tB.id, courseId: cB.id, studentId: sB.id });
    await make({ teacherId: tB.id, kind: "ai_budget" });
    // 받는 교사는 A인데 강좌는 B의 것: 이중 조건이 막는다
    await make({ teacherId: tA.id, courseId: cB.id, studentId: sB.id });
    // 받는 교사는 B인데 강좌는 A의 것
    await make({ teacherId: tB.id, courseId: cA.id, studentId: sA.id });

    const a = await page(sessionA);
    expect(a.items.map((i) => i.id)).toEqual([personal.id, mine.id]); // 최신순
    expect(a.unreadCount).toBe(2);
    const b = await page(sessionB);
    expect(b.items).toHaveLength(2);
    expect(b.items.every((i) => i.courseId === cB.id || i.courseId === null)).toBe(true);
    expect(JSON.stringify(b)).not.toContain(mine.id);
    expect(b.unreadCount).toBe(2);
  });

  it("응답 항목은 정해진 값만 담는다", async () => {
    const n = await make({ teacherId: tA.id, courseId: cA.id, studentId: sA.id });
    const { items } = await page(sessionA);
    expect(Object.keys(items[0]).sort()).toEqual(["body", "courseId", "createdAt", "id", "kind", "readAt", "studentId"]);
    expect(items[0].id).toBe(n.id);
  });

  it("지운 강좌의 알림(course_id가 null, student_id가 남음)은 아무에게도 보이지 않고 unreadCount에도 없다", async () => {
    const mover = await makeStudent({ course: cA });
    const gone = await makeCourse({ teacher: tA });
    const goneNotice = await make({ teacherId: tA.id, courseId: gone.id, studentId: mover.id });
    await moveStudent(tA.id, cA.id, mover.id, cA2.id, new Date()); // 학생은 내 다른 강좌로 옮겼고 알림은 gone에 남는다
    await deleteCourse(tA.id, gone.id);
    expect(await db.notification.findUnique({ where: { id: goneNotice.id } })).toMatchObject({ courseId: null, studentId: mover.id });
    const a = await page(sessionA);
    expect(a.items).toEqual([]);
    expect(a.unreadCount).toBe(0);
    expect((await page(sessionB)).items).toEqual([]);
    expect((await read(sessionA, goneNotice.id)).status).toBe(403);
    expect((await call(readAll, "POST", "/api/admin/notifications/read-all", { as: sessionA, empty: true })).status).toBe(200);
    expect((await db.notification.findUniqueOrThrow({ where: { id: goneNotice.id } })).readAt).toBeNull();
  });

  it("unread=1은 읽지 않은 것만, unreadCount는 필터와 무관한 같은 범위의 읽지 않은 수", async () => {
    await make({ teacherId: tA.id, courseId: cA.id, studentId: sA.id, readAt: new Date() });
    const unread = await make({ teacherId: tA.id, kind: "ai_budget" });
    await make({ teacherId: tB.id, kind: "ai_budget" });
    const filtered = await page(sessionA, "?unread=1");
    expect(filtered.items.map((i) => i.id)).toEqual([unread.id]);
    expect(filtered.unreadCount).toBe(1);
    expect((await page(sessionA)).items).toHaveLength(2);
  });

  it("limit=0이면 목록 없이 수만, 기본 30·최대 100, 형식 오류는 400 invalid_request", async () => {
    await make({ teacherId: tA.id, kind: "ai_budget" });
    expect(await page(sessionA, "?limit=0")).toEqual({ items: [], nextCursor: null, unreadCount: 1 });
    for (const q of ["?limit=101", "?limit=-1", "?limit=abc", "?limit=1.5", "?unread=2", "?cursor=zzz", "?cursor="]) {
      const res = await get(sessionA, q);
      expect(res.status, q).toBe(400);
      expect(await errorCode(res), q).toBe("invalid_request");
    }
  });

  it("limit 없이 부르면 30건, limit=100이면 100건까지 돌려주고 이어 읽을 커서가 있다", async () => {
    await db.notification.createMany({ data: Array.from({ length: 101 }, () => ({ teacherId: tA.id, kind: "ai_budget", body: "본문" })) });
    for (const [query, count] of [["", 30], ["?limit=100", 100]] as const) {
      const p = await page(sessionA, query);
      expect(p.items, query).toHaveLength(count);
      expect(p.nextCursor, query).not.toBeNull();
    }
  });

  it("커서 페이지: (created_at, id) 내림차순으로 겹침·빠짐 없이 이어지고 끝에서 nextCursor는 null", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.unshift((await make({ teacherId: tA.id, kind: "ai_budget" })).id);
    // 같은 시각 두 건: id로 순서를 가른다
    const t = new Date(Date.UTC(2095, 0, 1));
    const x = await db.notification.create({ data: { teacherId: tA.id, kind: "ai_budget", body: "x", createdAt: t } });
    const y = await db.notification.create({ data: { teacherId: tA.id, kind: "ai_budget", body: "y", createdAt: t } });
    const tied = [x.id, y.id].sort().reverse();
    const expected = [...tied, ...ids];

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const p: Page = await page(sessionA, `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(p.items.length).toBeLessThanOrEqual(3);
      seen.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(expected);
  });

  it("커서를 바꿔도 범위는 넘지 못한다 (다른 교사의 알림 id를 넣어도 나오지 않는다)", async () => {
    const other = await make({ teacherId: tB.id, kind: "ai_budget" });
    await make({ teacherId: tA.id, kind: "ai_budget" });
    const forged = Buffer.from(`${new Date(Date.UTC(2200, 0, 1)).toISOString()}|${other.id}`).toString("base64url");
    const p = await page(sessionA, `?cursor=${forged}`);
    expect(p.items.map((i) => i.id)).not.toContain(other.id);
  });
});

describe("POST /api/admin/notifications/:id/read", () => {
  it("읽음 처리하면 200 { id, readAt }이고 DB에 read_at이 남는다", async () => {
    const n = await make({ teacherId: tA.id, courseId: cA.id, studentId: sA.id });
    const res = await read(sessionA, n.id);
    expect(res.status).toBe(200);
    const body = await json<{ id: string; readAt: string }>(res);
    expect(body.id).toBe(n.id);
    const row = await db.notification.findUniqueOrThrow({ where: { id: n.id } });
    expect(row.readAt?.toISOString()).toBe(body.readAt);
  });

  it("이미 읽은 알림은 200이고 read_at을 덮어쓰지 않는다 (멱등)", async () => {
    const earlier = new Date("2094-01-01T00:00:00.000Z");
    const n = await make({ teacherId: tA.id, kind: "ai_budget", readAt: earlier });
    const res = await read(sessionA, n.id);
    expect(res.status).toBe(200);
    expect((await json<{ readAt: string }>(res)).readAt).toBe(earlier.toISOString());
    const again = await read(sessionA, n.id);
    expect(again.status).toBe(200);
    expect((await db.notification.findUniqueOrThrow({ where: { id: n.id } })).readAt?.toISOString()).toBe(earlier.toISOString());
  });

  it("범위 밖 id(다른 교사·없는 id·형식 오류·교사 불일치 강좌)는 모두 같은 403이고 아무것도 바뀌지 않는다", async () => {
    const theirs = await make({ teacherId: tB.id, courseId: cB.id, studentId: sB.id });
    const theirsPersonal = await make({ teacherId: tB.id, kind: "ai_budget" });
    const crossed = await make({ teacherId: tA.id, courseId: cB.id, studentId: sB.id });
    const bodies: unknown[] = [];
    for (const id of [theirs.id, theirsPersonal.id, crossed.id, crypto.randomUUID(), "not-a-uuid"]) {
      const res = await read(sessionA, id);
      expect(res.status, id).toBe(403);
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(await db.notification.count({ where: { readAt: { not: null } } })).toBe(0);
  });

  it("무세션 401, 다른 사이트 Origin은 403", async () => {
    const n = await make({ teacherId: tA.id, kind: "ai_budget" });
    expect((await read(undefined, n.id)).status).toBe(401);
    const res = await call(readOne, "POST", `/api/admin/notifications/${n.id}/read`, { as: sessionA, empty: true, origin: "https://evil.test", params: { id: n.id } });
    expect(res.status).toBe(403);
    expect((await db.notification.findUniqueOrThrow({ where: { id: n.id } })).readAt).toBeNull();
  });

  it("읽음 처리 뒤 배지 수가 줄어든다", async () => {
    const n = await make({ teacherId: tA.id, kind: "ai_budget" });
    await make({ teacherId: tA.id, kind: "ai_budget" });
    expect((await page(sessionA, "?limit=0")).unreadCount).toBe(2);
    await read(sessionA, n.id);
    expect((await page(sessionA, "?limit=0")).unreadCount).toBe(1);
  });
});

describe("POST /api/admin/notifications/read-all", () => {
  const all = (as: string | undefined, origin?: string) => call(readAll, "POST", "/api/admin/notifications/read-all", { as, empty: true, origin });

  it("내 범위의 읽지 않은 알림만 읽음으로 바꾸고 { updated }를 돌려준다. 이미 읽은 것·남의 것·지운 강좌 것은 그대로", async () => {
    const earlier = new Date("2094-01-01T00:00:00.000Z");
    const done = await make({ teacherId: tA.id, kind: "ai_budget", readAt: earlier });
    const a1 = await make({ teacherId: tA.id, courseId: cA.id, studentId: sA.id });
    const a2 = await make({ teacherId: tA.id, kind: "ai_budget" });
    const b1 = await make({ teacherId: tB.id, courseId: cB.id, studentId: sB.id });
    const crossed = await make({ teacherId: tA.id, courseId: cB.id, studentId: sB.id });
    const orphan = await make({ teacherId: tA.id, courseId: null, studentId: sA.id });

    const res = await all(sessionA);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ updated: 2 });
    const rows = new Map((await db.notification.findMany()).map((r) => [r.id, r.readAt]));
    expect(rows.get(a1.id)).not.toBeNull();
    expect(rows.get(a2.id)).not.toBeNull();
    expect(rows.get(done.id)?.toISOString()).toBe(earlier.toISOString());
    expect(rows.get(b1.id)).toBeNull();
    expect(rows.get(crossed.id)).toBeNull();
    expect(rows.get(orphan.id)).toBeNull();
    expect(await json(await all(sessionA))).toEqual({ updated: 0 });
    expect((await page(sessionA)).unreadCount).toBe(0);
  });

  it("무세션 401, 다른 사이트 Origin 403", async () => {
    await make({ teacherId: tA.id, kind: "ai_budget" });
    expect((await all(undefined)).status).toBe(401);
    expect((await all(sessionA, "https://evil.test")).status).toBe(403);
    expect(await db.notification.count({ where: { readAt: { not: null } } })).toBe(0);
  });
});

describe("duplicate_session 생성 조건 (ADR 0023 3절)", () => {
  it("지운 강좌에 남은 읽지 않은 알림이 그 학생의 새 강좌 알림을 막지 않는다", async () => {
    const student = await makeStudent({ course: cA });
    const gone = await makeCourse({ teacher: tA });
    const old = await make({ teacherId: tA.id, courseId: gone.id, studentId: student.id });
    await moveStudent(tA.id, cA.id, student.id, cA2.id, new Date());
    // 위 moveStudent는 student가 cA에 있어야 하는데 방금 만든 cA 학생이므로 통과한다. 이제 cA2 소속이다.
    await deleteCourse(tA.id, gone.id);
    expect(await db.notification.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ courseId: null, readAt: null });

    await createSession({ studentId: student.id });
    await createSession({ studentId: student.id });
    await db.$transaction((tx) => noteDuplicateSessions(tx, { id: student.id, courseId: cA2.id, number: student.number, name: student.name, teacherId: tA.id }, new Date()));

    const created = await db.notification.findMany({ where: { studentId: student.id, kind: "duplicate_session", courseId: cA2.id } });
    expect(created).toHaveLength(1);
    // 보이는 쪽: 새 알림만 나오고, 읽기 전에 다시 만들지는 않는다
    const seen = (await page(sessionA)).items.map((i) => i.id);
    expect(seen).toEqual([created[0].id]);
    await db.$transaction((tx) => noteDuplicateSessions(tx, { id: student.id, courseId: cA2.id, number: student.number, name: student.name, teacherId: tA.id }, new Date()));
    expect(await db.notification.count({ where: { studentId: student.id, courseId: cA2.id } })).toBe(1);
  });
});
