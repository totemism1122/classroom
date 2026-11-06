import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { requireOwner, requirePasswordChange, requireStudent, requireTeacher } from "@/modules/auth/guards";
import { createSession, revokeAllForStudent, revokeSession } from "@/modules/auth/session";
import { makeTeacher, makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

// 쿠키 읽기(next/headers)만 대체한다. 가드와 세션 로직은 실제 DB로 시험한다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", () => ({ readSessionToken: async () => cookie.token }));

let w: World;
/** 임시 비밀번호를 아직 바꾸지 않은 교사(ADR 0021). 강좌를 소유한 교사에 대한 시험은 whilePasswordChangePending(teacherA)으로 따로 한다. */
let fresh: { id: string };
beforeAll(async () => {
  await resetDb();
  w = await makeWorld();
  fresh = await makeTeacher({ mustChangePassword: true });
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
const asTeacher = async (teacherId: string, at?: Date) => (cookie.token = (await createSession({ teacherId }, at)).token);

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
    await asTeacher(w.teacherA.id, new Date(Date.now() - 8 * 3600_000 - 1000));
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

  it("만료된 교사 세션(8시간)은 403이 아니라 401", async () => {
    await asTeacher(w.teacherA.id, new Date(Date.now() - 9 * 3600_000));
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

  it("임시 비밀번호를 아직 바꾸지 않은 교사는 세션이 유효해도 courseId 유무와 관계없이 403", async () => {
    await asTeacher(fresh.id);
    expect(await rejection(requireTeacher())).toMatchObject({ status: 403, code: "forbidden" });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
  });

  it("강좌를 소유한 교사도 교체 전이면 403이고, 바꾼 뒤에는 같은 세션이 통과한다 (세션이 아니라 DB 값을 요청마다 읽는다)", async () => {
    await asTeacher(w.teacherA.id);
    expect(await requireTeacher(w.courseA.id)).toBeDefined();
    await db.teacher.update({ where: { id: w.teacherA.id }, data: { mustChangePassword: true } }); // reset이 이미 발급된 세션에도 즉시 적용된다
    try {
      expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
      expect(await rejection(requireTeacher())).toMatchObject({ status: 403 });
    } finally {
      await db.teacher.update({ where: { id: w.teacherA.id }, data: { mustChangePassword: false } });
    }
    expect(await requireTeacher(w.courseA.id)).toBeDefined();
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

  it("교체 전 교사·학생 세션은 403, 무세션은 401", async () => {
    expect(await rejection(requireOwner())).toMatchObject({ status: 401 });
    const owner = await makeTeacher({ role: "owner", mustChangePassword: true });
    await asTeacher(owner.id);
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
    await asStudent(w.studentA1.id);
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
  });
});

describe("비활성 교사 (방어 심층화)", () => {
  afterEach(async () => {
    await db.teacher.update({ where: { id: w.teacherA.id }, data: { disabledAt: null } });
  });

  it("세션이 살아 있어도 requireTeacher·requireOwner 모두 403", async () => {
    await asTeacher(w.teacherA.id);
    expect(await requireTeacher(w.courseA.id)).toBeDefined();
    await db.teacher.update({ where: { id: w.teacherA.id }, data: { disabledAt: new Date() } });
    expect(await rejection(requireTeacher())).toMatchObject({ status: 403 });
    expect(await rejection(requireTeacher(w.courseA.id))).toMatchObject({ status: 403 });
    expect(await rejection(requireOwner())).toMatchObject({ status: 403 });
  });

  it("교체 전 상태의 비활성 교사도 requirePasswordChange가 403", async () => {
    await asTeacher(fresh.id);
    expect(await requirePasswordChange()).toBeDefined();
    await db.teacher.update({ where: { id: fresh.id }, data: { disabledAt: new Date() } });
    try {
      expect(await rejection(requirePasswordChange())).toMatchObject({ status: 403 });
    } finally {
      await db.teacher.update({ where: { id: fresh.id }, data: { disabledAt: null } });
    }
  });
});

describe("requirePasswordChange (auth/teacher/password용, ADR 0021)", () => {
  it("임시 비밀번호를 아직 바꾸지 않은 교사의 유효한 세션만 통과한다", async () => {
    await asTeacher(fresh.id);
    expect(await requirePasswordChange()).toMatchObject({ teacherId: fresh.id });
  });

  it("이미 바꾼 교사의 세션과 학생 세션은 403", async () => {
    await asTeacher(w.teacherA.id);
    expect(await rejection(requirePasswordChange())).toMatchObject({ status: 403, code: "forbidden" });
    await asStudent(w.studentA1.id);
    expect(await rejection(requirePasswordChange())).toMatchObject({ status: 403 });
  });

  it("무세션·만료·폐기는 401", async () => {
    expect(await rejection(requirePasswordChange())).toMatchObject({ status: 401 });
    await asTeacher(fresh.id, new Date(Date.now() - 9 * 3600_000));
    expect(await rejection(requirePasswordChange())).toMatchObject({ status: 401 });
    const token = await asTeacher(fresh.id);
    await revokeSession(token);
    expect(await rejection(requirePasswordChange())).toMatchObject({ status: 401 });
  });
});
