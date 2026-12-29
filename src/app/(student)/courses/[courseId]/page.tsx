import type { Metadata } from "next";
import Link from "next/link";
import { CourseAccessCard } from "@/components/access/course-access-card";
import { MyWorkDownload } from "@/components/access/my-work-download";
import { LoginNotice } from "@/components/auth/login-notice";
import { PrivacyLink } from "@/components/shell/privacy-link";
import { studentLabel } from "@/lib/format";
import { parseNotice } from "@/lib/notice-kinds";
import { getStudentContext } from "./student-context";

export const metadata: Metadata = { title: "강좌 홈" };

const ENTRY_POINTS = [
  { path: "materials", label: "수업자료", hint: "선생님이 올린 자료와 영상" },
  { path: "problems", label: "연습문제", hint: "소단원별 문제 풀기" },
  { path: "portfolio", label: "포트폴리오", hint: "수업 기록을 계속 쌓아 가는 표" },
  { path: "assessment", label: "수행평가", hint: "작성하고 제출하는 표" },
];

// 강좌 홈(이슈 #8, 진입점 이슈 108). 가드는 레이아웃과 따로 여기서도 부른다(getStudentContext 안의 requireStudentPage).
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
  const kind = parseNotice(notice);

  return (
    <>
      {kind && <LoginNotice kind={kind} studentNumber={me.number} />}
      <h1 className="text-2xl font-semibold">{me.courseLabel}</h1>
      <p className="mt-2 text-fg-muted">{studentLabel(me)}</p>
      <ul className="mt-6 grid gap-2 md:grid-cols-2" aria-label="바로가기">
        {ENTRY_POINTS.map(({ path, label, hint }) => (
          <li key={path}>
            <Link href={`/courses/${courseId}/${path}`} className="flex min-h-touch flex-col gap-1 rounded border border-line bg-bg p-4 hover:bg-accent-soft">
              <span className="font-semibold">{label}</span>
              <span className="text-head font-normal text-fg-muted">{hint}</span>
            </Link>
          </li>
        ))}
      </ul>
      <CourseAccessCard courseId={courseId} />
      <MyWorkDownload courseId={courseId} />
      <PrivacyLink />
    </>
  );
}
