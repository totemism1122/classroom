import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { listStudents } from "@/modules/courses/students";
import { makeCourse, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

// 교사 명단의 마지막 접속 시각(이슈 309): 남아 있는 세션의 last_seen_at만 쓴다.

let world: World;
beforeEach(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(() => db.$disconnect());

let token = 0;
const session = (studentId: string, lastSeenAt: string, revokedAt: Date | null = null) =>
  db.session.create({ data: { studentId, tokenHash: `seen-${++token}`, lastSeenAt: new Date(lastSeenAt), expiresAt: new Date(lastSeenAt), revokedAt } });

describe("명단의 마지막 접속", () => {
  it("학생의 세션 가운데 가장 늦은 시각을 보이고(끝난 세션 포함), 세션이 없으면 null이다. 다른 과목의 접속은 섞지 않는다", async () => {
    const course = world.courseA;
    const other = await makeCourse({ teacher: world.teacherA, year: world.year, subject: "과학" });
    const seen = await makeStudent({ course, number: 11, name: "가" });
    await makeStudent({ course, number: 12, name: "나" });
    const elsewhere = await makeStudent({ course: other, number: 1, name: "가" });
    await session(seen.id, "2026-12-01T00:00:00Z");
    await session(seen.id, "2026-12-03T00:00:00Z", new Date("2026-12-04T00:00:00Z"));
    await session(elsewhere.id, "2026-12-20T00:00:00Z");

    const rows = await listStudents(world.teacherA.id, course.id);
    expect(rows.filter((r) => r.number > 10).map((r) => [r.number, r.lastSeenAt])).toEqual([
      [11, "2026-12-03T00:00:00.000Z"],
      [12, null],
    ]);
  });
});
