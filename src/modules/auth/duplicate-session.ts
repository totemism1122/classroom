import type { Prisma } from "@/generated/prisma/client";
import { studentLabel } from "@/lib/format";

export type NoticeStudent = {
  id: string;
  courseId: string;
  number: number;
  name: string | null;
  /** 알림을 받을 담당 교사 */
  teacherId: string;
};

/**
 * 같은 학생의 활성 세션이 2개 이상이면 교사 대시보드 경고용 알림을 남긴다(읽지 않은 같은 종류가 없을 때만).
 * 새 세션을 만든 같은 트랜잭션 안에서 부른다(코드 로그인·remember 로그인 공통, ADR 0012·0013).
 */
export async function noteDuplicateSessions(
  tx: Pick<Prisma.TransactionClient, "session" | "notification">,
  student: NoticeStudent,
  at: Date,
): Promise<void> {
  const activeSessions = await tx.session.count({
    where: { studentId: student.id, revokedAt: null, expiresAt: { gt: at } },
  });
  if (activeSessions < 2) return;
  const pending = await tx.notification.findFirst({
    where: { studentId: student.id, kind: "duplicate_session", readAt: null },
    select: { id: true },
  });
  if (pending) return;
  await tx.notification.create({
    data: {
      teacherId: student.teacherId,
      courseId: student.courseId,
      studentId: student.id,
      kind: "duplicate_session",
      body: `${studentLabel(student)} 학생이 여러 기기에서 동시에 로그인해 있습니다.`,
    },
  });
}
