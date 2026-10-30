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

/** 같은 강좌의 명단 변경을 직렬화한다(번호 채우기·명단 반영이 겹쳐도 번호가 두 번 만들어지지 않게). 트랜잭션 안에서 부른다. */
export async function lockCourse(tx: Prisma.TransactionClient, courseId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM courses WHERE id = ${courseId}::uuid FOR UPDATE`;
}
