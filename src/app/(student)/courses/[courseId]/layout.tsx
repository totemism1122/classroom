import { PageLoginEnded } from "@/components/access/bottom-notices";
import { PendingSyncRunner } from "@/components/sheets/sync-runner";
import { AppShell, type NavItem } from "@/components/shell/app-shell";
import { StudentBadge } from "@/components/shell/student-badge";
import { getStudentContext } from "./student-context";

export default async function CourseLayout({ children, params }: { children: React.ReactNode; params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const me = await getStudentContext(courseId); // 가드: 로그아웃 상태·다른 강좌면 로그인 화면으로
  const nav: NavItem[] = [
    { key: "home", label: "강좌 홈", icon: "home", href: `/courses/${courseId}` },
    { key: "materials", label: "수업자료", icon: "materials", href: `/courses/${courseId}/materials`, prefix: true },
    { key: "problems", label: "연습문제", icon: "problems", href: `/courses/${courseId}/problems`, prefix: true },
    { key: "portfolio", label: "포트폴리오", icon: "portfolio", href: `/courses/${courseId}/portfolio`, prefix: true },
    { key: "assessment", label: "수행평가", icon: "assessment", href: `/courses/${courseId}/assessment`, prefix: true },
  ];
  return (
    <AppShell title={me.courseLabel} nav={nav} account={{ primary: `${me.number}번`, secondary: me.name ?? undefined, shownInHeader: true }} logoutTo="/login" headerEnd={<StudentBadge number={me.number} name={me.name} />}>
      <PendingSyncRunner studentId={me.studentId} courseId={courseId} />
      {children}
      <PageLoginEnded />
    </AppShell>
  );
}
