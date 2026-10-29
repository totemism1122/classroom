import { db } from "@/lib/db";

// 가드·세션·/me 시험이 함께 쓰는 가상 데이터. 시드 시험이 행 수를 세므로 반드시 destroyWorld로 지운다.
export type World = Awaited<ReturnType<typeof createWorld>>;

const YEAR = 2094;

export async function createWorld(tag: string) {
  const email = (name: string) => `${tag}-${name}@example.test`;
  const [teacherA, teacherB] = await Promise.all([
    db.teacher.create({ data: { email: email("a"), passwordHash: "x", role: "owner" } }),
    db.teacher.create({ data: { email: email("b"), passwordHash: "x", role: "teacher" } }),
  ]);
  const year = await db.schoolYear.create({
    data: { year: YEAR, startsOn: new Date(`${YEAR}-03-02`), endsOn: new Date(`${YEAR + 1}-02-28`) },
  });
  const courseA = await db.course.create({
    data: { schoolYearId: year.id, teacherId: teacherA.id, subject: "수학", grade: 1, classNo: 1 },
  });
  const courseB = await db.course.create({
    data: { schoolYearId: year.id, teacherId: teacherB.id, subject: "수학", grade: 1, classNo: 2 },
  });
  const student = (courseId: string, number: number, name: string, status: "active" | "inactive" = "active") =>
    db.student.create({
      data: { courseId, number, name, status, codeHash: `${tag}-hash-${courseId}-${number}`, codeIssuedAt: new Date() },
    });
  const [studentA1, studentA2, studentB1, inactiveA] = await Promise.all([
    student(courseA.id, 1, "가학생"),
    student(courseA.id, 2, "나학생"),
    student(courseB.id, 1, "다학생"),
    student(courseA.id, 3, "휴학생", "inactive"),
  ]);
  return { tag, year, teacherA, teacherB, courseA, courseB, studentA1, studentA2, studentB1, inactiveA };
}

export async function destroyWorld(world: World) {
  const studentIds = [world.studentA1, world.studentA2, world.studentB1, world.inactiveA].map((s) => s.id);
  const teacherIds = [world.teacherA.id, world.teacherB.id];
  await db.session.deleteMany({ where: { OR: [{ studentId: { in: studentIds } }, { teacherId: { in: teacherIds } }] } });
  await db.student.deleteMany({ where: { id: { in: studentIds } } });
  await db.course.deleteMany({ where: { id: { in: [world.courseA.id, world.courseB.id] } } });
  await db.schoolYear.deleteMany({ where: { id: world.year.id } });
  await db.teacher.deleteMany({ where: { id: { in: teacherIds } } });
}
