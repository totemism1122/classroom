import type { TeacherRole } from "@/generated/prisma/enums";
import { db } from "@/lib/db";

// 조립형 빌더. 시험이 필요한 만큼만 지정하고 나머지는 겹치지 않는 값으로 채운다.
// 카운터는 시험 파일(모듈 인스턴스)마다 따로 돈다. 파일 시작에서 resetDb()를 부르므로 이름·번호가 앞 파일과 겹칠 일이 없다.

export const DEFAULT_YEAR = 2094;
let seq = 0;
const next = () => ++seq;

export type TeacherSpec = {
  email?: string;
  passwordHash?: string;
  /** 기본 teacher. owner 권한이 필요한 시험만 owner로 만든다. */
  role?: TeacherRole;
  mustChangePassword?: boolean;
  tempPasswordExpiresAt?: Date | null;
  disabledAt?: Date | null;
};

export async function makeTeacher(spec: TeacherSpec = {}) {
  const id = crypto.randomUUID();
  return db.teacher.create({
    data: {
      id,
      email: spec.email ?? `teacher-${next()}@example.test`,
      passwordHash: spec.passwordHash ?? "x",
      role: spec.role ?? "teacher",
      mustChangePassword: spec.mustChangePassword ?? false,
      tempPasswordExpiresAt: spec.tempPasswordExpiresAt ?? null,
      disabledAt: spec.disabledAt ?? null,
    },
  });
}

/**
 * 교사가 임시 비밀번호를 아직 바꾸지 않은 상태(must_change_password, ADR 0021)에서 fn을 실행하고, 끝나면 원래대로 돌린다.
 * 그동안 이 교사의 세션은 모두 "교체 전 세션"이다: 강좌 소유자인데도 교사 가드가 403으로 거부하는지 볼 때 쓴다.
 */
export async function whilePasswordChangePending<T>(teacherId: string, fn: () => Promise<T>): Promise<T> {
  await db.teacher.update({ where: { id: teacherId }, data: { mustChangePassword: true } });
  try {
    return await fn();
  } finally {
    await db.teacher.update({ where: { id: teacherId }, data: { mustChangePassword: false } });
  }
}

export type YearSpec = { year?: number; readOnly?: boolean };

export async function makeSchoolYear({ year = DEFAULT_YEAR, readOnly = false }: YearSpec = {}) {
  return db.schoolYear.create({
    data: { year, startsOn: new Date(`${year}-03-02`), endsOn: new Date(`${year + 1}-02-28`), readOnly },
  });
}

export type CourseSpec = {
  teacher: { id: string };
  /** 없으면 기본 학년도(DEFAULT_YEAR)를 한 번 만들어 같은 파일의 강좌가 나눠 쓴다. */
  year?: { id: string };
  subject?: string;
  grade?: number;
  classNo?: number;
  rememberEnabled?: boolean;
};

export async function makeCourse(spec: CourseSpec) {
  const year = spec.year ?? (await db.schoolYear.findUnique({ where: { year: DEFAULT_YEAR } })) ?? (await makeSchoolYear());
  return db.course.create({
    data: {
      schoolYearId: year.id,
      teacherId: spec.teacher.id,
      subject: spec.subject ?? "수학",
      grade: spec.grade ?? 1,
      classNo: spec.classNo ?? next(),
      rememberEnabled: spec.rememberEnabled ?? false,
    },
  });
}

export type StudentSpec = {
  course: { id: string };
  number?: number;
  name?: string | null;
  status?: "active" | "inactive";
  /** 실제 로그인이 필요하면 `await hashCode(코드)`를 넘긴다. 기본은 어떤 코드와도 맞지 않는 값. */
  codeHash?: string;
  codeIssuedAt?: Date;
};

export async function makeStudent(spec: StudentSpec) {
  const number = spec.number ?? next();
  return db.student.create({
    data: {
      courseId: spec.course.id,
      number,
      name: spec.name === undefined ? `학생${number}` : spec.name,
      status: spec.status ?? "active",
      codeHash: spec.codeHash ?? `test-hash-${spec.course.id}-${number}-${next()}`,
      codeIssuedAt: spec.codeIssuedAt ?? new Date(),
    },
  });
}

/**
 * 가드·세션·로그인 시험이 함께 쓰는 월드: 교사 A(owner)·B(teacher), 각자 강좌 하나, A 강좌에 학생 둘과 비활성 학생 하나, B 강좌에 학생 하나.
 * 파일 시작에서 resetDb() 뒤에 한 번 만든다.
 */
export async function makeWorld() {
  const teacherA = await makeTeacher({ role: "owner" });
  const teacherB = await makeTeacher({ role: "teacher" });
  const year = await makeSchoolYear();
  const courseA = await makeCourse({ teacher: teacherA, year, classNo: 1 });
  const courseB = await makeCourse({ teacher: teacherB, year, classNo: 2 });
  const studentA1 = await makeStudent({ course: courseA, number: 1, name: "가학생" });
  const studentA2 = await makeStudent({ course: courseA, number: 2, name: "나학생" });
  const studentB1 = await makeStudent({ course: courseB, number: 1, name: "다학생" });
  const inactiveA = await makeStudent({ course: courseA, number: 3, name: "휴학생", status: "inactive" });
  return { year, teacherA, teacherB, courseA, courseB, studentA1, studentA2, studentB1, inactiveA };
}

export type World = Awaited<ReturnType<typeof makeWorld>>;
