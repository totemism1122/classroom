import { GraduationCap, Users } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { getTeacherContext } from "./teacher-context";

export const metadata: Metadata = { title: "관리자 홈" };

const LINK = "inline-flex min-h-touch items-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft";

// 가드는 레이아웃과 따로 여기서도 부른다(getTeacherContext 안의 requireTeacherPage).
export default async function AdminHomePage() {
  const me = await getTeacherContext();
  return (
    <>
      <h1 className="text-2xl font-semibold">관리자 홈</h1>
      <p className="mt-2 text-fg-muted">{me.email}</p>
      <div className="mt-6 flex flex-wrap gap-3">
        <Link href="/admin/courses" className={LINK}>
          <GraduationCap aria-hidden className="size-5" />
          강좌와 명단
        </Link>
        {me.role === "owner" && (
          <Link href="/admin/teachers" className={LINK}>
            <Users aria-hidden className="size-5" />
            교사 계정
          </Link>
        )}
      </div>
      <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">감사 기록 화면은 준비 중입니다.</p>
    </>
  );
}
