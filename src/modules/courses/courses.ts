import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { now } from "@/lib/time";
import { record } from "@/modules/audit";
import { revokeAllRememberForCourse, revokeAllRememberForStudent } from "@/modules/auth/remember";
import { lockLinkGroup } from "./link-members";
import { staleRoster } from "./students";
import { assertWritable, loadOwnCourse, lockCourse, lockCourseStudents } from "./scope";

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

const yearNotFound = () => new HttpError(400, "학년도를 찾을 수 없습니다.", "invalid_request");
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
  if (!year) throw yearNotFound();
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
    // 위에서 읽은 학년도가 그 사이에 지워지면 외래키 검사에서 걸린다.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") throw yearNotFound();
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
  try {
    return await db.$transaction(async (tx) => {
      // 강좌 행을 먼저 잠그고 그 안에서 현재 값을 읽는다: 읽기 전용 판정과 "실제로 바뀐 필드" 계산이 같은 스냅숏을 본다.
      // 자동 로그인 끄기는 묶인 과목의 강좌·학생까지 ADR 0038 4절의 순서(강좌 id 순 → 학생 전부)로 한 번에 잠근다.
      let linked: { studentId: string }[] = [];
      if (patch.rememberEnabled === false) {
        const students = await tx.student.findMany({ where: { courseId, course: { teacherId } }, select: { id: true } });
        const locked = await lockLinkGroup(tx, teacherId, students.map((s) => s.id), [courseId]);
        if (!locked) throw staleRoster();
        linked = locked;
      } else await lockCourse(tx, courseId);
      const before = await loadOwnCourse(teacherId, courseId, tx);
      if (!onlyTurnsRememberOff(patch)) assertWritable(before);
      // 끄기는 이 강좌 학생들의 remember 토큰을 같은 트랜잭션에서 폐기한다: 쿠키를 내밀 때만 거부하면 나중에 다시 켰을 때 옛 쿠키가 되살아난다.
      // 이미 열린 세션은 끊지 않는다(세션 수명 12h 그대로). 읽기 전용 여부와 무관하다. 이미 꺼진 강좌에 다시 보내도 폐기는 한다(변경 없음, 감사 기록 없음).
      // 폐기 전에 학생 행을 잠가, 학생 행을 잡은 채 토큰을 INSERT하는 진행 중의 로그인이 커밋된 뒤의 스냅숏으로 폐기한다.
      // 반드시 강좌 UPDATE보다 먼저다: subject·grade·classNo를 바꾸는 UPDATE는 강좌 행에 FOR UPDATE를 걸어 FK 검사의 KEY SHARE와 충돌한다.
      // 그 상태로 학생 행을 기다리면, 학생 행을 쥔 채 강좌 행 KEY SHARE(알림 INSERT, remember 회전)를 요청하는 트랜잭션과 교착한다.
      if (patch.rememberEnabled === false) {
        await lockCourseStudents(tx, courseId);
        await revokeAllRememberForCourse(courseId, now(), tx);
        if (linked.length > 0) await revokeAllRememberForStudent(linked.map((m) => m.studentId), now(), tx);
      }
      const changed = (Object.keys(patch) as (keyof CoursePatch)[]).filter((key) => patch[key] !== undefined && patch[key] !== before[key]);
      if (changed.length > 0) {
        const { count } = await tx.course.updateMany({ where: { id: courseId, teacherId }, data: patch });
        if (count !== 1) throw new HttpError(403, "접근 권한이 없습니다.");
      }
      const row = await tx.course.findFirstOrThrow({ where: { id: courseId, teacherId }, select: VIEW });
      if (changed.length > 0) {
        const meta = { fields: changed, ...(changed.includes("rememberEnabled") && { rememberEnabled: patch.rememberEnabled }) };
        await record({ actorType: "teacher", actorId: teacherId, courseId, action: "course.update", target: courseId, meta }, tx);
      }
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
