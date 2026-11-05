import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { requireMfaPending, requireOwner, requireStudent, requireTeacher } from "@/modules/auth/guards";
import { createSession, revokeAllForStudent, revokeSession } from "@/modules/auth/session";
import { makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

// 쿠키 읽기(next/headers)만 대체한다. 가드와 세션 로직은 실제 DB로 시험한다.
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

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpError);
  return error as HttpError;
}
const asStudent = async (studentId: string, at?: Date) => (cookie.token = (await createSession({ studentId }, at)).token);
const asTeacher = async (teacherId: string, mfaPending = false, at?: Date) =>
  (cookie.token = (await createSession({ teacherId, mfaPending }, at)).token);

describe("401: 세션 없음·만료·폐기", () => {
  it("쿠키가 없으면 두 가드 모두 401", async () => {
    expect(await rejection(requireStudent())).toMatchObject({ status: 401, code: "unauthorized" });
    expect(await rejection(requireStudent(w.courseA.id))).toMatchObject({ status: 401 });
    expect(await rejection(requireTeacher())).toMatchObject({ status: 401 });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 401 });
  });

  it("모르는 토큰은 401", async () => {
    cookie.token = "forged-token-that-was-never-issued";
    expect(await rejection(requireStudent())).toMatchObject({ status: 401 });
  });

  it("만료된 세션은 401 (학생 12시간, 교사 8시간)", async () => {
    await asStudent(w.studentA1.id, new Date(Date.now() - 12 * 3600_000 - 1000));
    expect(await rejection(requireStudent(w.courseA.id))).toMatchObject({ status: 401 });
    await asTeacher(w.teacherA.id, false, new Date(Date.now() - 8 * 3600_000 - 1000));
    expect(await rejection(requireTeacher())).toMatchObject({ status: 401 });
  });

  it("폐기된 세션은 401", async () => {
    const token = await asStudent(w.studentA1.id);
    await requireStudent(w.courseA.id); // 폐기 전에는 통과
    await revokeSession(token);
    expect(await rejection(requireStudent(w.courseA.id))).toMatchObject({ status: 401 });
  });

  it("학생별 전부 폐기하면 그 학생의 모든 세션이 401", async () => {
    const first = await asStudent(w.studentA1.id);
    await asStudent(w.studentA1.id);
    await revokeAllForStudent(w.studentA1.id);
    cookie.token = first;
    expect(await rejection(requireStudent())).toMatchObject({ status: 401 });
  });

  it("만료된 mfa_pending 세션(10분)은 403이 아니라 401", async () => {
    await asTeacher(w.teacherA.id, true, new Date(Date.now() - 11 * 60_000));
    expect(await rejection(requireTeacher())).toMatchObject({ status: 401 });
  });
});

describe("requireStudent", () => {
  it("본인 세션이면 studentId·courseId를 돌려준다 (courseId 생략 가능)", async () => {
    await asStudent(w.studentA1.id);
    expect(await requireStudent()).toMatchObject({ studentId: w.studentA1.id, courseId: w.courseA.id });
    expect(await requireStudent(w.courseA.id)).toMatchObject({ studentId: w.studentA1.id, courseId: w.courseA.id });
  });

  it("타 강좌 학생은 403", async () => {
    await asStudent(w.studentA1.id);
    const err = await rejection(requireStudent(w.courseB.id));
    expect(err).toMatchObject({ status: 403, code: "forbidden" });
  });

  it("courseId가 uuid 형식이 아니어도 DB 오류 없이 403", async () => {
    await asStudent(w.studentA1.id);
    expect(await rejection(requireStudent("not-a-uuid"))).toMatchObject({ status: 403 });
  });

  it("비활성 학생은 세션이 있어도 403", async () => {
    await asStudent(w.inactiveA.id);
    expect(await rejection(requireStudent(w.courseA.id))).toMatchObject({ status: 403 });
    expect(await rejection(requireStudent())).toMatchObject({ status: 403 });
  });

  it("교사 세션은 학생 가드에서 403", async () => {
    await asTeacher(w.teacherA.id);
    expect(await rejection(requireStudent(w.courseA.id))).toMatchObject({ status: 403 });
  });
});

describe("requireTeacher", () => {
  it("담당 강좌면 teacherId를 돌려준다 (courseId 생략 가능)", async () => {
    await asTeacher(w.teacherA.id);
    expect(await requireTeacher()).toMatchObject({ teacherId: w.teacherA.id, role: "owner" });
    expect(await requireTeacher(w.courseA.id)).toMatchObject({ teacherId: w.teacherA.id, courseId: w.courseA.id });
  });

  it("학생 세션으로 requireTeacher는 403", async () => {
    await asStudent(w.studentA1.id);
    expect(await rejection(requireTeacher())).toMatchObject({ status: 403, code: "forbidden" });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
  });

  it("담당이 아닌 강좌는 403, 없는 강좌와 구별되지 않는다", async () => {
    await asTeacher(w.teacherA.id);
    const other = await rejection(requireTeacher(w.courseB.id));
    const missing = await rejection(requireTeacher("00000000-0000-4000-8000-000000000000"));
    const malformed = await rejection(requireTeacher("not-a-uuid"));
    for (const e of [other, missing, malformed]) expect(e).toMatchObject({ status: 403, code: "forbidden" });
    expect([missing.message, malformed.message]).toEqual([other.message, other.message]);
  });

  it("TOTP 전(mfa_pending) 교사 세션은 courseId 유무와 관계없이 403", async () => {
    await asTeacher(w.teacherA.id, true);
    expect(await rejection(requireTeacher())).toMatchObject({ status: 403 });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
  });
});

describe("requireOwner (ADR 0014)", () => {
  it("owner 교사 세션은 통과한다", async () => {
    await asTeacher(w.teacherA.id);
    expect(await requireOwner()).toMatchObject({ teacherId: w.teacherA.id, role: "owner" });
  });

  it("teacher 역할은 403", async () => {
    await asTeacher(w.teacherB.id);
    expect(await requireTeacher()).toMatchObject({ role: "teacher" }); // 일반 교사 가드는 통과
    expect(await rejection(requireOwner())).toMatchObject({ status: 403, code: "forbidden" });
  });

  it("mfa_pending·학생 세션은 owner여도 403, 무세션은 401", async () => {
    expect(await rejection(requireOwner())).toMatchObject({ status: 401 });
    await asTeacher(w.teacherA.id, true);
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
    await asStudent(w.studentA1.id);
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
  });
});

describe("비활성 교사 (방어 심층화)", () => {
  afterEach(async () => {
    await db.teacher.update({ where: { id: w.teacherA.id }, data: { disabledAt: null } });
  });

  it("세션이 살아 있어도 requireTeacher·requireOwner·requireMfaPending 모두 403", async () => {
    await asTeacher(w.teacherA.id);
    expect(await requireTeacher(w.courseA.id)).toBeDefined();
    await db.teacher.update({ where: { id: w.teacherA.id }, data: { disabledAt: new Date() } });
    expect(await rejection(requireTeacher())).toMatchObject({ status: 403 });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
    await asTeacher(w.teacherA.id, true);
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 403 });
  });
});

describe("requireMfaPending (auth/teacher/totp·setup용)", () => {
  it("유효한 mfa_pending 교사 세션만 통과한다", async () => {
    await asTeacher(w.teacherA.id, true);
    expect(await requireMfaPending()).toMatchObject({ teacherId: w.teacherA.id });
  });

  it("정식 교사 세션과 학생 세션은 403", async () => {
    await asTeacher(w.teacherA.id, false);
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 403 });
    await asStudent(w.studentA1.id);
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 403 });
  });

  it("무세션·만료(10분)·폐기는 401", async () => {
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 401 });
    await asTeacher(w.teacherA.id, true, new Date(Date.now() - 11 * 60_000));
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 401 });
    const token = await asTeacher(w.teacherA.id, true);
    await revokeSession(token);
    expect(await rejection(requireMfaPending())).toMatchObject({ status: 401 });
  });
});
