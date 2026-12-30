import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

// 절대 규칙 2의 좁은 예외(ADR 0038): 내 묶음의 **다른 행**을 읽는 곳은 이 함수 하나다. 강좌 id와 학생 id만 돌려주고 학생이 쓴 내용은 읽지 않는다.
// 인자는 session.studentId이거나, 확인을 마친 코드·remember 토큰의 학생 id만 넘긴다.
// 부를 수 있는 파일은 tests/unit/linked-members-static.test.ts가 고정한다.
export function linkedMembers(studentId: string, client: Pick<Prisma.TransactionClient, "studentLinkMember"> = db): Promise<{ studentId: string; courseId: string }[]> {
  return client.studentLinkMember.findMany({
    where: { link: { members: { some: { studentId } } }, studentId: { not: studentId } },
    select: { studentId: true, courseId: true },
    orderBy: { studentId: "asc" },
  });
}
