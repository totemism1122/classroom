import { notFound } from "next/navigation";
import { cache } from "react";
import { db } from "@/lib/db";
import { requireTeacherPage } from "@/modules/auth/page-guards";

// 관리자 화면의 레이아웃과 페이지가 함께 쓰는 본인 정보(student-context.ts와 같은 구조). 조회 조건은 가드가 돌려준 teacherId다.
export const getTeacherContext = cache(async () => {
  const { teacherId, role } = await requireTeacherPage();
  const teacher = await db.teacher.findUnique({ where: { id: teacherId }, select: { email: true } });
  if (!teacher) notFound();
  return { teacherId, email: teacher.email, role };
});
