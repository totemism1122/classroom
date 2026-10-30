import type { Metadata } from "next";
import { LoginNotice, type NoticeKind } from "@/components/auth/login-notice";
import { getStudentContext } from "./student-context";

export const metadata: Metadata = { title: "강좌 홈" };

const NOTICES: readonly NoticeKind[] = ["auto-login", "remember-off"];

// 자리표시 페이지(이슈 #8). 가드는 레이아웃과 따로 여기서도 부른다(getStudentContext 안의 requireStudentPage).
export default async function CourseHomePage({
  params,
  searchParams,
}: {
  params: Promise<{ courseId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { courseId } = await params;
  const me = await getStudentContext(courseId);
  const { notice } = await searchParams;
  const kind = NOTICES.find((k) => k === notice);

  return (
    <>
      {kind && <LoginNotice kind={kind} studentNumber={me.number} />}
      <h1 className="text-2xl font-semibold">{me.courseLabel}</h1>
      <p className="mt-2 text-fg-muted">
        {me.number}번{me.name ? ` ${me.name}` : ""}
      </p>
      <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">수업자료, 연습문제, 포트폴리오, 수행평가는 준비 중입니다.</p>
    </>
  );
}
