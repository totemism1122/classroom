import type { Metadata } from "next";
import { getTeacherContext } from "./teacher-context";

export const metadata: Metadata = { title: "관리자 홈" };

// 자리표시 페이지(이슈 #8). 가드는 레이아웃과 따로 여기서도 부른다(getTeacherContext 안의 requireTeacherPage).
export default async function AdminHomePage() {
  const me = await getTeacherContext();
  return (
    <>
      <h1 className="text-2xl font-semibold">관리자 홈</h1>
      <p className="mt-2 text-fg-muted">{me.email}</p>
      <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">강좌, 교사 계정, 감사 기록 화면은 준비 중입니다.</p>
    </>
  );
}
