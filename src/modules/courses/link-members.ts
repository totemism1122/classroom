import type { Prisma } from "@/generated/prisma/client";
import { record } from "@/modules/audit";
import { revokeAllRememberForStudent } from "@/modules/auth/remember";
import { revokeAllForStudent } from "@/modules/auth/session";
import { lockCourse, lockStudents } from "./scope";

// 묶음(ADR 0038)의 잠금과 구성원 빼기. 묶기·풀기·이동·이름 바꿈·개인 삭제가 함께 쓴다.
// 구성원 조회에는 교사 소유 조건을 건다(절대 규칙 2). teacherId가 null인 것은 운영자 스크립트의 개인 삭제뿐이다.

type Tx = Prisma.TransactionClient;
export type LinkActor = { teacherId: string | null };

const actorOf = ({ teacherId }: LinkActor) => ({ actorType: teacherId ? ("teacher" as const) : ("system" as const), actorId: teacherId });
const scope = (teacherId: string | null) => (teacherId ? { course: { teacherId } } : {});

/** 이 학생들이 든 묶음들의 구성원 전부. */
export const linkGroupOf = (tx: Tx, teacherId: string | null, studentIds: string[]) =>
  tx.studentLinkMember.findMany({
    where: { link: { members: { some: { studentId: { in: studentIds } } } }, ...scope(teacherId) },
    select: { linkId: true, studentId: true, courseId: true },
    orderBy: { studentId: "asc" },
  });

/**
 * ADR 0038 4절의 잠금 순서: 관련 강좌(id 순) → 학생 행 전부를 한 문장으로 id 순 → 구성원 다시 읽기.
 * `studentIds`(작업 대상)와 그들의 묶음에 든 학생이 모두 대상이다. 다시 읽은 구성원이 다르면 null(호출한 쪽이 409로 되돌린다).
 * 돌려주는 것은 **잠근 뒤에 읽은** 구성원이다. 호출한 쪽은 잠그기 전에 읽은 것을 쓰지 말고 이것만 쓴다.
 */
export async function lockLinkGroup(tx: Tx, teacherId: string | null, studentIds: string[], courseIds: string[]) {
  const before = await linkGroupOf(tx, teacherId, studentIds);
  await lockCourse(tx, ...courseIds, ...before.map((m) => m.courseId));
  const students = [...new Set([...studentIds, ...before.map((m) => m.studentId)])];
  await lockStudents(tx, students);
  const locked = await linkGroupOf(tx, teacherId, studentIds);
  return JSON.stringify(locked) === JSON.stringify(before) ? locked : null;
}

/** 학생들의 remember 토큰과 세션을 모두 끊는다(위 순서의 마지막 걸음: 토큰 → 세션). 묶인 학생은 묶음 전체를 넘긴다(ADR 0038 4절). */
export async function revokeLogins(tx: Tx, studentIds: string[], at: Date): Promise<void> {
  if (studentIds.length === 0) return;
  await revokeAllRememberForStudent(studentIds, at, tx);
  await revokeAllForStudent(studentIds, at, tx);
}

/** 강좌 안의 묶인 학생들까지 위 순서로 잠근다(명단 반영). 잠근 뒤의 구성원을 돌려주고, 그 사이 묶인 학생이 달라졌으면 null. */
export async function lockCourseLinks(tx: Tx, teacherId: string, courseId: string) {
  const linked = () => tx.studentLinkMember.findMany({ where: { courseId, ...scope(teacherId) }, select: { studentId: true }, orderBy: { studentId: "asc" } });
  const before = await linked();
  const locked = await lockLinkGroup(tx, teacherId, before.map((m) => m.studentId), [courseId]);
  return locked && JSON.stringify(await linked()) === JSON.stringify(before) ? locked : null;
}

export async function recordUnlink(tx: Tx, actor: LinkActor, member: { studentId: string; courseId: string }): Promise<void> {
  await record({ ...actorOf(actor), courseId: member.courseId, action: "student.unlink", target: member.studentId }, tx);
}

/** 구성원이 둘 미만이 된 묶음을 지운다. 남은 한 명에게는 풀렸다는 기록을 남긴다. */
export async function dropIfSingle(tx: Tx, actor: LinkActor, linkId: string): Promise<void> {
  const left = await tx.studentLinkMember.findMany({ where: { linkId, ...scope(actor.teacherId) }, select: { studentId: true, courseId: true } });
  if (left.length >= 2) return;
  for (const member of left) await recordUnlink(tx, actor, member);
  await tx.studentLink.deleteMany({ where: { id: linkId, ...(actor.teacherId ? { teacherId: actor.teacherId } : {}) } });
}

/** 학생을 묶음에서 뺀다(묶여 있지 않았으면 false). 강좌 이동은 학생 행을 UPDATE하기 전에 부른다(외래 키). */
export async function leaveLink(tx: Tx, actor: LinkActor, studentId: string): Promise<boolean> {
  const member = await tx.studentLinkMember.findFirst({ where: { studentId, ...scope(actor.teacherId) }, select: { linkId: true, studentId: true, courseId: true } });
  if (!member) return false;
  await tx.studentLinkMember.deleteMany({ where: { studentId, ...scope(actor.teacherId) } });
  await recordUnlink(tx, actor, member);
  await dropIfSingle(tx, actor, member.linkId);
  return true;
}
