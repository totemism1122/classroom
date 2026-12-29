import type { Metadata } from "next";
import { PasswordChangePanel } from "@/components/admin/password-change-panel";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { getTeacherContext } from "../teacher-context";

export const metadata: Metadata = { title: "내 계정" };

// 교사 본인의 계정 화면(ADR 0033). 첫 줄 가드, 조회 조건은 가드가 돌려준 teacherId다(teacher-context).
export default async function AccountPage() {
  await requireTeacherPage();
  const me = await getTeacherContext();
  return <PasswordChangePanel email={me.email} />;
}
