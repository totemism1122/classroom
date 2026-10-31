import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse } from "./scope";

// 강좌. 모든 조회·쓰기에 teacherId 조건이 붙는다: 내 강좌만 보이고, 만들면 teacher_id는 항상 본인이다(ADR 0014).
// 호출하는 라우트가 requireTeacher()(강좌 id가 있으면 requireTeacher(courseId))를 통과한 뒤에만 부른다.

export type CourseView = {
  id: string;
  schoolYear: { id: string; year: number; readOnly: boolean };
  subject: string;
  grade: number;
  classNo: number;
  rememberEnabled: boolean;
  studentCount: number;
};

const VIEW = {
  id: true,
  subject: true,
  grade: true,
  classNo: true,
  rememberEnabled: true,
  schoolYear: { select: { id: true, year: true, readOnly: true } },
  _count: { select: { students: true } },
} satisfies Prisma.CourseSelect;

const toView = ({ _count, ...rest }: Prisma.CourseGetPayload<{ select: typeof VIEW }>): CourseView => ({ ...rest, studentCount: _count.students });

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
const duplicate = () => new HttpError(409, "같은 학년도·과목·학년·반의 강좌가 이미 있습니다.");

export async function listCourses(teacherId: string): Promise<CourseView[]> {
  const rows = await db.course.findMany({
    where: { teacherId },
    select: VIEW,
    orderBy: [{ schoolYear: { year: "desc" } }, { grade: "asc" }, { classNo: "asc" }, { subject: "asc" }],
  });
  return rows.map(toView);
}

export async function getCourse(teacherId: string, courseId: string): Promise<CourseView> {
  const row = await db.course.findFirst({ where: { id: courseId, teacherId }, select: VIEW });
  if (!row) throw new HttpError(403, "접근 권한이 없습니다.");
  return toView(row);
}

export type CourseInput = { schoolYearId: string; subject: string; grade: number; classNo: number };

export async function createCourse(teacherId: string, input: CourseInput): Promise<CourseView> {
  const year = await db.schoolYear.findUnique({ where: { id: input.schoolYearId }, select: { readOnly: true } });
  if (!year) throw new HttpError(400, "학년도를 찾을 수 없습니다.", "invalid_request");
  assertWritable({ schoolYear: year });
  try {
    return await db.$transaction(async (tx) => {
      const row = await tx.course.create({ data: { ...input, teacherId }, select: VIEW });
      await record(
        { actorType: "teacher", actorId: teacherId, courseId: row.id, action: "course.create", target: row.id, meta: { year: row.schoolYear.year, grade: row.grade, classNo: row.classNo } },
        tx,
      );
      return toView(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicate();
    throw error;
  }
}

export type CoursePatch = { subject?: string; grade?: number; classNo?: number; rememberEnabled?: boolean };

/** 이 변경이 `rememberEnabled:false` 하나뿐인가. 접근을 끊는 작업이라 읽기 전용 학년도에서도 허용한다(비활성화·재발급과 같다). 다른 필드가 섞이면 아니다. */
const onlyTurnsRememberOff = (patch: CoursePatch) => {
  const fields = Object.entries(patch).filter(([, value]) => value !== undefined);
  return fields.length === 1 && patch.rememberEnabled === false;
};

export async function updateCourse(teacherId: string, courseId: string, patch: CoursePatch): Promise<CourseView> {
  const course = await loadOwnCourse(teacherId, courseId);
  if (!onlyTurnsRememberOff(patch)) assertWritable(course);
  try {
    return await db.$transaction(async (tx) => {
      const { count } = await tx.course.updateMany({ where: { id: courseId, teacherId }, data: patch });
      if (count !== 1) throw new HttpError(403, "접근 권한이 없습니다.");
      const row = await tx.course.findFirstOrThrow({ where: { id: courseId, teacherId }, select: VIEW });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "course.update", target: courseId, meta: { fields: Object.keys(patch) } }, tx);
      return toView(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicate();
    throw error;
  }
}

/** 학생이 있는 강좌는 지우지 않는다(명단을 먼저 정리해야 한다). */
export async function deleteCourse(teacherId: string, courseId: string): Promise<void> {
  const course = await loadOwnCourse(teacherId, courseId);
  assertWritable(course);
  try {
    await db.$transaction(async (tx) => {
      const students = await tx.student.count({ where: { courseId } });
      if (students > 0) throw new HttpError(409, "학생이 있는 강좌는 삭제할 수 없습니다.", "not_empty");
      await tx.course.deleteMany({ where: { id: courseId, teacherId } });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "course.delete", target: courseId }, tx);
    });
  } catch (error) {
    // 다른 단계에서 이 강좌를 참조하는 행이 생기면 RESTRICT가 막는다.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      throw new HttpError(409, "이 강좌에 연결된 자료가 있어 삭제할 수 없습니다.", "not_empty");
    }
    throw error;
  }
}
