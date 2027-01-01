import type { Metadata } from "next";
import { CourseAccessCard } from "@/components/access/course-access-card";
import { MyWorkDownload } from "@/components/access/my-work-download";
import { LoginNotice } from "@/components/auth/login-notice";
import { HomeList, materialItem, opensItem, todoItem } from "@/components/home/home-list";
import { HomeRefresh } from "@/components/home/home-refresh";
import { HomeTodo } from "@/components/home/home-todo";
import { PrivacyLink } from "@/components/shell/privacy-link";
import { TwoPane } from "@/components/shell/two-pane";
import { openSignature } from "@/lib/home-refresh";
import { parseNotice } from "@/lib/notice-kinds";
import { TIMED_STUDENT_TABS } from "@/lib/student-tabs";
import { now } from "@/lib/time";
import { courseAccess } from "@/modules/access/settings";
import { listLinkedCourses } from "@/modules/auth/course-switch";
import { listRecentMaterials } from "@/modules/materials/service";
import { closedSheetTabs } from "@/modules/sheets/closed-tabs";
import { listMyEntries } from "@/modules/sheets/entries";
import { homeTodos } from "@/modules/sheets/home-todos";
import { getStudentContext } from "./student-context";

export const metadata: Metadata = { title: "강좌 홈" };

/** 「새로 올라온 것」에 담는 기간 */
const RECENT_MS = 7 * 24 * 3600_000;

// 강좌 홈(이슈 339, ADR 0040 5절). 가드는 레이아웃과 따로 여기서도 부른다(getStudentContext 안의 requireStudentPage).
// 내 표는 학생 id 조건으로만 읽고(listMyEntries), 수행평가가 시간 밖이면 읽지 않는다(표 목록 화면과 같은 판정).
export default async function CourseHomePage({
  params,
  searchParams,
}: {
  params: Promise<{ courseId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { courseId } = await params;
  const me = await getStudentContext(courseId);
  const closedTabs = await closedSheetTabs(courseId, now());
  const todos = homeTodos(await listMyEntries(me.studentId, courseId, closedTabs));
  const recent = await listRecentMaterials(courseId, new Date(now().getTime() - RECENT_MS));
  const access = await courseAccess(courseId, now());
  const { notice } = await searchParams;
  const kind = parseNotice(notice);

  // 과목마다 번호가 달라, 묶인 학생에게는 과목 이름을 함께 보인다(남의 계정으로 오해하지 않게).
  const linked = kind && (await listLinkedCourses(me.studentId)).length > 0;
  const who = linked ? `${me.courseLabel} ${me.number}번` : `${me.number}번`;
  // 지금 닫힌 탭. 곧 열리는 것이 먼저이고, 열리는 때를 모르는 것은 뒤다.
  const closed = TIMED_STUDENT_TABS.filter(({ tab }) => !access.tabs[tab].open)
    .map(({ tab, label }) => ({ tab, label, opensAt: access.tabs[tab].opensAt }))
    .sort((a, b) => (a.opensAt === null ? 1 : b.opensAt === null ? -1 : a.opensAt.localeCompare(b.opensAt)));

  return (
    <>
      {kind && <LoginNotice kind={kind} who={who} />}
      <HomeRefresh courseId={courseId} served={openSignature(access.tabs)} />
      <TwoPane
        narrow="content-first"
        list={
          <HomeList
            groups={[
              { id: "todo", title: "지금 할 것", items: todos.map((t) => todoItem(courseId, t)) },
              { id: "recent", title: "새로 올라온 것", items: recent.map((m) => materialItem(courseId, m)) },
              { id: "next", title: "다음에 열리는 것", items: closed.map((t) => opensItem(courseId, t)) },
            ]}
          />
        }
      >
        <h1 className="break-words text-2xl font-semibold">{me.courseLabel}</h1>
        {todos[0] ? <HomeTodo key={todos[0].id} courseId={courseId} todo={todos[0]} /> : <p className="mt-4 border-y border-line py-4 text-fg-muted">지금 열린 과제가 없습니다</p>}
        <CourseAccessCard courseId={courseId} initial={access} />
        <MyWorkDownload courseId={courseId} />
        <PrivacyLink />
      </TwoPane>
    </>
  );
}
