import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { courseLabel } from "@/lib/format";
import { record } from "@/modules/audit";
import { lockCourse, lockStudents } from "@/modules/courses/scope";
import { linkedMembers } from "./linked";
import { createSession, hashSessionToken, type CreatedSession } from "./session";

// 묶인 과목 목록과 과목 바꾸기(ADR 0038 3절). 절대 규칙 2의 예외(linkedMembers)를 쓰며, 다른 행에서는 강좌 id·학생 id·상태만 읽는다.

/** 묶인 다른 과목의 강좌 id. 평가 중 AI 안내(7절)에 쓴다. */
export async function linkedCourseIds(studentId: string): Promise<string[]> {
  return (await linkedMembers(studentId)).map((m) => m.courseId);
}

export type LinkedCourse = { courseId: string; label: string };

/** 바꿀 수 있는 과목(묶였고 그 행이 사용 중). 묶이지 않았으면 빈 목록이다. */
export async function listLinkedCourses(studentId: string): Promise<LinkedCourse[]> {
  const members = await linkedMembers(studentId);
  if (members.length === 0) return [];
  const rows = await db.student.findMany({
    where: { id: { in: members.map((m) => m.studentId) }, status: "active" },
    select: { course: { select: { id: true, subject: true, grade: true, classNo: true } } },
    orderBy: [{ course: { subject: "asc" } }, { courseId: "asc" }],
  });
  return rows.map(({ course }) => ({ courseId: course.id, label: courseLabel(course) }));
}

const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

/**
 * 지금 세션을 버리고 묶인 과목의 학생으로 새 세션을 만든다. 만료 시각은 이어받는다(번갈아 바꿔 늘릴 수 없다).
 * 잠금 순서(ADR 0038 4절): 강좌 → 묶음의 학생 전부 → 구성원 다시 읽기 → 세션. 지금 세션을 조건부로 폐기해 정확히 1건일 때만 만든다:
 * 가드를 지난 뒤 커밋된 재발급·비활성화가 폐기한 세션으로는 새 세션이 생기지 않는다.
 */
export function switchCourse(
  current: { studentId: string; courseId: string; sessionId: string },
  targetCourseId: unknown,
  at: Date,
): Promise<{ courseId: string; session: CreatedSession }> {
  const { studentId, courseId, sessionId } = current;
  return db.$transaction(async (tx) => {
    const before = await linkedMembers(studentId, tx);
    const target = before.find((m) => m.courseId === targetCourseId);
    if (!target) throw forbidden();
    await lockCourse(tx, courseId, ...before.map((m) => m.courseId));
    await lockStudents(tx, [studentId, ...before.map((m) => m.studentId)]);
    if (JSON.stringify(await linkedMembers(studentId, tx)) !== JSON.stringify(before)) {
      throw new HttpError(409, "과목 정보가 그 사이 바뀌었습니다. 새로 고친 뒤 다시 시도해 주세요.", "conflict");
    }
    if ((await tx.student.count({ where: { id: target.studentId, status: "active" } })) !== 1) throw forbidden();

    const old = await tx.session.findUnique({ where: { id: sessionId }, select: { expiresAt: true } });
    // 세션 만료 비교다(시간대 검사의 대상이 아니다, ADR 0011).
    const { count } = await tx.session.updateMany({ where: { id: sessionId, studentId, revokedAt: null, expiresAt: { gt: at } }, data: { revokedAt: at } });
    if (!old || count !== 1) throw new HttpError(401, "로그인이 필요합니다.");

    const created = await createSession({ studentId: target.studentId }, at, tx);
    await tx.session.update({ where: { tokenHash: hashSessionToken(created.token) }, data: { expiresAt: old.expiresAt } });
    await record(
      { actorType: "student", actorId: studentId, courseId, action: "student.course_switch", target: target.studentId, meta: { courseId: target.courseId } },
      tx,
    );
    const maxAgeSeconds = Math.max(1, Math.ceil((old.expiresAt.getTime() - at.getTime()) / 1000));
    return { courseId: target.courseId, session: { token: created.token, expiresAt: old.expiresAt, maxAgeSeconds } };
  });
}
