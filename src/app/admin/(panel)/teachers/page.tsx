import type { Metadata } from "next";
import { TeachersPanel, type TeacherRow } from "@/components/admin/teachers-panel";
import { requireOwnerPage } from "@/modules/auth/page-guards";
import { listTeachers } from "@/modules/auth/teacher-accounts";

export const metadata: Metadata = { title: "교사 계정" };

// 첫 줄 가드: owner가 아니면 403 화면(로그인으로 보내지 않는다, ADR 0016). 해시·TOTP 비밀은 목록에 없다.
export default async function TeachersPage() {
  const { teacherId } = await requireOwnerPage();
  const teachers: TeacherRow[] = (await listTeachers()).map((t) => ({
    ...t,
    tempPasswordExpiresAt: t.tempPasswordExpiresAt?.toISOString() ?? null,
    totpEnabledAt: t.totpEnabledAt?.toISOString() ?? null,
    disabledAt: t.disabledAt?.toISOString() ?? null,
  }));
  return <TeachersPanel initialTeachers={teachers} selfId={teacherId} />;
}
