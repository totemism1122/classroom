import type { Metadata } from "next";
import Link from "next/link";
import { CourseAccessCard } from "@/components/access/course-access-card";
import { MyWorkDownload } from "@/components/access/my-work-download";
import { LoginNotice } from "@/components/auth/login-notice";
import { PrivacyLink } from "@/components/shell/privacy-link";
import { parseNotice } from "@/lib/notice-kinds";
import { now } from "@/lib/time";
import { studentAccess } from "@/modules/access/settings";
import { listLinkedCourses } from "@/modules/auth/course-switch";
import { linkedMembers } from "@/modules/auth/linked";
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

  // 과목마다 번호가 달라, 묶인 학생에게는 과목 이름을 함께 보인다(남의 계정으로 오해하지 않게).
  const linked = kind && (await listLinkedCourses(me.studentId)).length > 0;
  const who = linked ? `${me.courseLabel} ${me.number}번` : `${me.number}번`;
  const access = await studentAccess(courseId, me.studentId, (await linkedMembers(me.studentId)).map((m) => m.courseId), now());

  return (
    <>
      {kind && <LoginNotice kind={kind} who={who} />}
      <h1 className="text-2xl font-semibold">{me.courseLabel}</h1>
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
      <CourseAccessCard courseId={courseId} initial={access} />
      <MyWorkDownload courseId={courseId} />
      <PrivacyLink />
    </>
  );
}
