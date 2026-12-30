import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminMe } from "@/app/api/admin/me/route";
import { GET as health } from "@/app/api/health/route";
import { GET as me } from "@/app/api/me/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { makeWorld, whilePasswordChangePending, type World } from "./support/builders";
import { resetDb } from "./support/reset";

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", () => ({ readSessionToken: async () => cookie.token }));

let w: World;
beforeAll(async () => {
  await resetDb();
  w = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(() => {
  cookie.token = undefined;
});

const asStudent = async (studentId: string) => (cookie.token = (await createSession({ studentId })).token);
const asTeacher = async (teacherId: string) => (cookie.token = (await createSession({ teacherId })).token);

describe("GET /api/me (학생)", () => {
  it("본인의 번호·이름·강좌만 돌려주고 code_hash는 없다", async () => {
    await asStudent(w.studentA1.id);
    const res = await me();
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown;
    expect(body).toEqual({
      student: { number: 1, name: "가학생", course: { id: w.courseA.id, subject: "수학", grade: 1, classNo: 1 } },
      linked: [],
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain(w.studentA1.codeHash);
    expect(text).not.toMatch(/code_?hash/i);
  });

  it("세션마다 자기 자신만 본다 (같은 강좌의 다른 학생 정보가 섞이지 않는다)", async () => {
    await asStudent(w.studentA2.id);
    const body = (await (await me()).json()) as { student: { number: number; name: string } };
    expect(body.student).toMatchObject({ number: 2, name: "나학생" });
    expect(JSON.stringify(body)).not.toContain("가학생");
  });

  it("무세션 401, 교사 세션 403, 비활성 학생 403 - 모두 {error:{code,message}}", async () => {
    let res = await me();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });

    await asTeacher(w.teacherA.id);
    res = await me();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "forbidden", message: expect.any(String) } });

    await asStudent(w.inactiveA.id);
    expect((await me()).status).toBe(403);
  });
});

describe("GET /api/admin/me (교사)", () => {
  it("본인 정보와 담당 강좌만 돌려주고 비밀 열은 없다", async () => {
    await asTeacher(w.teacherA.id);
    const res = await adminMe();
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown;
    expect(body).toEqual({
      teacher: { email: w.teacherA.email, role: "owner" },
      courses: [{ id: w.courseA.id, year: 2094, subject: "수학", grade: 1, classNo: 1 }],
    });
    expect(JSON.stringify(body)).not.toMatch(/password/i);
  });

  it("다른 교사의 강좌는 보이지 않는다", async () => {
    await asTeacher(w.teacherB.id);
    const body = (await (await adminMe()).json()) as { courses: { id: string }[] };
    expect(body.courses.map((c) => c.id)).toEqual([w.courseB.id]);
  });

  it("무세션 401, 학생 세션 403, 임시 비밀번호 교체 전 교사 403", async () => {
    expect((await adminMe()).status).toBe(401);
    await asStudent(w.studentA1.id);
    expect((await adminMe()).status).toBe(403);
    await asTeacher(w.teacherA.id);
    await whilePasswordChangePending(w.teacherA.id, async () => {
      expect((await adminMe()).status).toBe(403);
    });
    expect((await adminMe()).status).toBe(200);
  });
});

describe("GET /api/health", () => {
  it("세션 없이도 DB 연결을 확인해 200을 돌려준다", async () => {
    const res = await health();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("DB에 닿지 못하면 내부 정보 없이 503을 돌려준다", async () => {
    const spy = vi.spyOn(db, "$queryRaw").mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.1:5432"));
    try {
      const res = await health();
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: { code: "unavailable", message: "데이터베이스에 연결할 수 없습니다." } });
    } finally {
      spy.mockRestore();
    }
  });
});
