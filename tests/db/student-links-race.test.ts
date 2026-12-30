import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { eraseByOperator } from "@/modules/courses/erasure";
import { linkStudents, unlinkStudents } from "@/modules/courses/links";
import { moveStudent } from "@/modules/courses/students";
import { makeCourse, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

// 묶기(ADR 0038)의 겹침. 시간에 기대지 않는다: 잠금 대기가 보이는 것을 확인한 뒤 다음 걸음을 뗀다.

// 묶음을 잠그기 직전에 다른 작업을 끼워 넣는 걸음(한 번만 돈다).
const hook = vi.hoisted(() => ({ beforeLock: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("@/modules/courses/link-members", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/courses/link-members")>();
  return {
    ...actual,
    lockLinkGroup: async (...args: Parameters<typeof actual.lockLinkGroup>) => {
      const step = hook.beforeLock;
      hook.beforeLock = undefined;
      await step?.();
      return actual.lockLinkGroup(...args);
    },
  };
});

let world: World;
let math: { id: string };
let science: { id: string };
type Course = { id: string };
const student = (course: Course, number = 11) => makeStudent({ course, number, name: "한두리" });

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
});
beforeEach(async () => {
  await resetDb();
  world = await makeWorld();
  math = world.courseA;
  science = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학" });
});
afterAll(async () => {
  await db.$disconnect();
});

const teacher = () => world.teacherA.id;
const pick = (...rows: { id: string }[]) => rows.map((r) => ({ id: r.id, name: "한두리" }));
const members = async () => (await db.studentLinkMember.findMany()).map((m) => m.studentId).sort();

/** `work`가 잠금을 기다리기 시작할 때까지 본다. 기다리지 않고 끝나 버리면 실패한다. */
async function expectWaiting(work: Promise<unknown>): Promise<void> {
  let settled = false;
  void work.then(
    () => (settled = true),
    () => (settled = true),
  );
  await expect
    .poll(async () => {
      if (settled) throw new Error("잠금을 기다리지 않고 끝났습니다.");
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return n;
    })
    .toBeGreaterThan(0);
}

/** 트랜잭션을 연 채로 `held`를 하고, 놓으라고 할 때 커밋한다. */
async function hold(held: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let release = () => {};
  let ready = () => {};
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const done = db.$transaction(
    async (tx) => {
      await held(tx);
      ready();
      await gate;
    },
    { timeout: 30_000 },
  );
  await Promise.race([isReady, done]);
  return async () => {
    release();
    await done;
  };
}

/** 묶기가 하는 일(강좌·학생 잠금 뒤 구성원 INSERT)을 커밋 전 상태로 붙잡는다. */
const holdLinking = (a: { id: string }, b: { id: string }) =>
  hold(async (tx) => {
    for (const id of [math.id, science.id].sort()) await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM students WHERE id = ANY(${[a.id, b.id]}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
    const base = { teacherId: teacher(), schoolYearId: world.year.id };
    const { id: linkId } = await tx.studentLink.create({ data: base });
    await tx.studentLinkMember.createMany({ data: [{ ...base, linkId, studentId: a.id, courseId: math.id }, { ...base, linkId, studentId: b.id, courseId: science.id }] });
  });

describe("겹침", () => {
  it("풀기가 잠그기 전에 한 명이 이동하면, 이미 빠진 학생의 기록을 또 남기지 않는다", async () => {
    const korean = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "국어" });
    const target = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
    const [a, b, c] = [await student(math), await student(science), await student(korean)];
    await linkStudents(teacher(), [pick(a, b, c)]);
    const [link] = await db.studentLink.findMany();
    hook.beforeLock = () => moveStudent(teacher(), math.id, a.id, target.id, new Date());
    await unlinkStudents(teacher(), link.id);
    expect(await db.auditLog.count({ where: { action: "student.unlink", target: a.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "student.unlink" } })).toBe(3);
    expect(await members()).toEqual([]);
  });

  it("묶기가 커밋되기 전에 시작한 개인 삭제는 한 명짜리 묶음을 남기지 않는다(409 뒤 다시 하면 지워진다)", async () => {
    const [a, b] = [await student(math), await student(science)];
    const commit = await holdLinking(a, b);
    const erasing = eraseByOperator(a.id, "11 한두리");
    const settled = erasing.then(
      () => "done",
      (e: { status?: number }) => e.status,
    );
    await expectWaiting(erasing);
    await commit();
    expect(await settled).toBe(409);
    expect(await members()).toEqual([a.id, b.id].sort());
    await eraseByOperator(a.id, "11 한두리");
    expect(await members()).toEqual([]);
    expect(await db.studentLink.count()).toBe(0);
  });

  it("이동이 잠금을 기다리는 사이 묶였으면 409이고 묶음은 온전하다(다시 읽기)", async () => {
    const target = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "영어" });
    const [a, b] = [await student(math), await student(science)];
    const commit = await holdLinking(a, b);
    const moving = moveStudent(teacher(), math.id, a.id, target.id, new Date());
    const settled = moving.then(
      () => "done",
      (e: { status?: number }) => e.status,
    );
    await expectWaiting(moving);
    await commit();
    expect(await settled).toBe(409);
    expect(await members()).toEqual([a.id, b.id].sort());
    expect((await db.student.findUniqueOrThrow({ where: { id: a.id } })).courseId).toBe(math.id);
  });

  it("풀기는 묶인 다른 과목의 강좌 잠금을 기다린다(강좌 잠금)", async () => {
    const [a, b] = [await student(math), await student(science)];
    await linkStudents(teacher(), [pick(a, b)]);
    const [link] = await db.studentLink.findMany();
    const release = await hold((tx) => tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${science.id}::uuid FOR NO KEY UPDATE`);
    const unlinking = unlinkStudents(teacher(), link.id);
    try {
      await expectWaiting(unlinking);
    } finally {
      await release();
    }
    await unlinking;
    expect(await members()).toEqual([]);
  });
});
