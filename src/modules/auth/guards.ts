import type { TeacherRole } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { readSessionToken } from "./request-session";
import { findActiveSession } from "./session";

// 절대 규칙 1: 모든 API 라우트 핸들러의 첫 문장은 `await requireStudent(...)` / `await requireTeacher(...)`.
// 반환된 studentId·teacherId로 이후 모든 조회에 소유자 조건을 건다(절대 규칙 2).
// courseId를 생략하면 역할과 세션 유효성만 검사한다. 강좌 데이터에 닿는 라우트는 반드시 넘긴다(ADR 0010).
// 실패 시 HttpError를 throw하며, 응답 변환은 apiRoute(src/lib/errors.ts)가 맡는다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const unauthorized = () => new HttpError(401, "로그인이 필요합니다.");
// 역할 불일치·타 강좌·없는 강좌·형식 오류를 같은 응답으로 묶어 존재 여부를 드러내지 않는다.
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

async function currentSession() {
  const token = await readSessionToken();
  if (!token) throw unauthorized();
  const session = await findActiveSession(token);
  if (!session) throw unauthorized();
  return session;
}

export type StudentContext = { studentId: string; courseId: string; sessionId: string };

export async function requireStudent(courseId?: string): Promise<StudentContext> {
  const session = await currentSession();
  if (!session.studentId || !session.student) throw forbidden();
  if (session.student.status !== "active") throw forbidden();
  if (courseId !== undefined && courseId !== session.student.courseId) throw forbidden();
  return { studentId: session.studentId, courseId: session.student.courseId, sessionId: session.id };
}

export type TeacherContext = {
  teacherId: string;
  role: TeacherRole;
  /** 인자로 courseId를 넘겼을 때만 있다 */
  courseId?: string;
  sessionId: string;
};

export async function requireTeacher(courseId?: string): Promise<TeacherContext> {
  const session = await currentSession();
  // 방어 심층화: 학생 id가 붙은 세션은 교사 가드를 통과할 수 없다.
  if (!session.teacherId || !session.teacher || session.studentId) throw forbidden();
  // 임시 비밀번호를 아직 바꾸지 않은 교사는 교사 기능을 쓸 수 없다(ADR 0021). 세션이 아니라 DB의 값을 요청마다 읽으므로
  // reset이 true로 쓰는 즉시 이미 발급된 세션에도 적용된다.
  if (session.teacher.mustChangePassword) throw forbidden();
  // 방어 심층화: 비활성화하면 세션도 폐기하지만, 폐기에서 빠진 세션이 있어도 비활성 교사는 통과할 수 없다.
  if (session.teacher.disabledAt) throw forbidden();
  if (courseId !== undefined) {
    if (!UUID.test(courseId)) throw forbidden();
    const owned = await db.course.findFirst({ where: { id: courseId, teacherId: session.teacherId }, select: { id: true } });
    if (!owned) throw forbidden();
  }
  return { teacherId: session.teacherId, role: session.teacher.role, courseId, sessionId: session.id };
}

/**
 * owner 전용 라우트(교사 계정 관리 등, ADR 0014)용: 교사 가드의 모든 검사에 role owner를 더한다. owner가 아니면 403.
 * 강좌 id를 받지 않는다(owner도 남의 강좌에는 접근하지 않는다).
 */
export async function requireOwner(): Promise<TeacherContext> {
  const context = await requireTeacher();
  if (context.role !== "owner") throw forbidden();
  return context;
}

export type PasswordChangeContext = { teacherId: string; sessionId: string };

/**
 * auth/teacher/password 전용: 임시 비밀번호를 아직 바꾸지 않은(must_change_password) 활성 교사의 유효한 세션만 통과시킨다(ADR 0021).
 * 이미 바꾼 교사·학생 세션은 403, 무세션·만료·폐기는 401.
 */
export async function requirePasswordChange(): Promise<PasswordChangeContext> {
  const session = await currentSession();
  if (!session.teacherId || !session.teacher || session.studentId || !session.teacher.mustChangePassword) throw forbidden();
  if (session.teacher.disabledAt) throw forbidden();
  return { teacherId: session.teacherId, sessionId: session.id };
}
