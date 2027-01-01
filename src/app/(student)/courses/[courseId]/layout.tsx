import { ReadOnlyNote, TabLock } from "@/components/access/tab-lock";
import { TabTimeLeft } from "@/components/access/tab-time-left";
import { PageLoginEnded } from "@/components/access/bottom-notices";
import { PendingSyncRunner } from "@/components/sheets/sync-runner";
import { AppShell, type NavItem } from "@/components/shell/app-shell";
import { CourseSwitcher } from "@/components/shell/course-switcher";
import { StudentBadge } from "@/components/shell/student-badge";
import { listLinkedCourses } from "@/modules/auth/course-switch";
import { getStudentContext } from "./student-context";

export default async function CourseLayout({ children, params }: { children: React.ReactNode; params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  const me = await getStudentContext(courseId); // 가드: 로그아웃 상태·다른 강좌면 로그인 화면으로
  const linked = await listLinkedCourses(me.studentId);
  const badge = <StudentBadge number={me.number} name={me.name} />;
  const home = `/courses/${courseId}`;
  const tab = (key: string, label: string, extra?: Partial<NavItem>): NavItem => ({ key, label, href: `${home}/${key}`, under: `${home}/${key}`, ...extra });
  const nav: NavItem[] = [
    { key: "home", label: "강좌 홈", href: home },
    tab("materials", "수업자료"),
    tab("problems", "연습문제"),
    tab("portfolio", "포트폴리오", {
      mark: <TabLock courseId={courseId} tab="portfolio" />,
      note: (
        <>
          <ReadOnlyNote courseId={courseId} />
          <TabTimeLeft courseId={courseId} tab="portfolio" />
        </>
      ),
    }),
    tab("assessment", "수행평가", { mark: <TabLock courseId={courseId} tab="assessment" />, note: <TabTimeLeft courseId={courseId} tab="assessment" /> }),
  ];
  return (
    <AppShell
      title={<p className="truncate font-semibold">{me.courseLabel}</p>}
      nav={nav}
      logoutTo="/login"
      headerEnd={
        linked.length > 0 ? (
          <>
            <CourseSwitcher studentId={me.studentId} current={{ courseId, label: me.courseLabel }} courses={linked} />
            {badge}
          </>
        ) : (
          badge
        )
      }
    >
      <PendingSyncRunner studentId={me.studentId} courseId={courseId} />
      {children}
      <PageLoginEnded />
    </AppShell>
  );
}
