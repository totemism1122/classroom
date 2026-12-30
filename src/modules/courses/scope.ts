import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";

// 강좌 범위 확인. 라우트의 requireTeacher(courseId)가 이미 소유를 검사했지만, 서비스도 teacherId로 다시 건다(절대 규칙 2, 심층 방어).
// 불일치와 없는 강좌는 같은 403이다.

type Client = Pick<Prisma.TransactionClient, "course">;

const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

const COURSE_SCOPE = {
  id: true,
  teacherId: true,
  subject: true,
  grade: true,
  classNo: true,
  rememberEnabled: true,
  schoolYear: { select: { id: true, year: true, readOnly: true } },
} satisfies Prisma.CourseSelect;

export type ScopedCourse = Prisma.CourseGetPayload<{ select: typeof COURSE_SCOPE }>;

/** 내 강좌만 돌려준다. 남의 강좌·없는 강좌는 403. */
export async function loadOwnCourse(teacherId: string, courseId: string, client: Client = db): Promise<ScopedCourse> {
  const course = await client.course.findFirst({ where: { id: courseId, teacherId }, select: COURSE_SCOPE });
  if (!course) throw forbidden();
  return course;
}

/** 쓰기 작업용: 읽기 전용 학년도의 강좌는 409. */
export function assertWritable(course: { schoolYear: { readOnly: boolean } }): void {
  if (course.schoolYear.readOnly) throw new HttpError(409, "읽기 전용 학년도입니다.", "read_only");
}

/**
 * 같은 강좌의 명단 변경을 직렬화한다(번호 채우기·명단 반영·번호 변경·이동이 겹쳐도 번호가 두 번 만들어지지 않게). 트랜잭션 안에서 부른다.
 * FOR NO KEY UPDATE: 알림 INSERT가 courses 행에 거는 외래키 KEY SHARE와 충돌하지 않는다.
 * 여러 강좌를 잠글 때는 id 순서로 잠가 서로 반대 방향의 이동이 교착하지 않게 한다.
 * 잠금 순서(전체): 강좌 → 학생 행 → remember 토큰 → 세션. 학생 로그인도 학생 행 → 토큰 → 세션이다.
 */
export async function lockCourse(tx: Prisma.TransactionClient, ...courseIds: string[]): Promise<void> {
  for (const id of [...new Set(courseIds)].sort()) {
    await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  }
}

/** 학생 행 여럿을 한 문장으로 id 순서로 잠근다(묶음 전체, ADR 0038 4절). 트랜잭션 안에서 강좌 잠금 다음에 부른다. */
export async function lockStudents(tx: Prisma.TransactionClient, studentIds: string[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM students WHERE id = ANY(${studentIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * 강좌의 모든 학생 행을 id 순으로 잠근다. 트랜잭션 안에서 lockCourse 다음에 부른다.
 * 강좌 단위 토큰 폐기(자동 로그인 끄기)가 진행 중인 로그인 트랜잭션(학생 행을 잠근 채 remember 토큰을 INSERT)이 끝난 뒤의 스냅숏으로 폐기하게 한다.
 * 잠금 순서(ADR 0013): 강좌 → 학생 행 → 토큰 → 세션.
 */
export async function lockCourseStudents(tx: Prisma.TransactionClient, courseId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM students WHERE course_id = ${courseId}::uuid ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * 학생 행을 잠그고 그 강좌 소속인지 확인한다(없거나 다른 강좌면 false). 재발급·비활성화·이동은 세션·remember를 폐기하기 전에 이것을 먼저 부른다:
 * 로그인 트랜잭션도 첫 문장에서 같은 행을 잠그므로, 폐기 뒤에 새 세션이 생기는 경합이 없다.
 */
export async function lockStudent(tx: Prisma.TransactionClient, courseId: string, studentId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM students WHERE id = ${studentId}::uuid AND course_id = ${courseId}::uuid FOR NO KEY UPDATE`;
  return rows.length === 1;
}
