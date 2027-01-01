"use client";

import { Check, ChevronDown } from "lucide-react";
import { usePathname } from "next/navigation";
import { NotificationBell } from "@/components/admin/notification-bell";
import { useHydrated } from "@/lib/use-hydrated";
import { AppShell, isNavActive, type NavItem } from "./app-shell";
import { BAND_BUTTON } from "./band";
import { GuardedLink } from "./guarded-link";
import { useMenu } from "./use-menu";

// 교사의 띠(ADR 0040 2절). 강좌 안인지는 주소의 id가 내 강좌 목록에 있는지로 정한다(/admin/courses/links는 강좌가 아니다).

export type ShellCourse = { id: string; label: string; year: number };

const COURSE_TABS = [
  { path: "students", label: "명단" },
  { path: "materials", label: "자료" },
  { path: "units", label: "문항" },
  { path: "templates", label: "수행평가·포트폴리오" },
  { path: "access", label: "시간표" },
  { path: "ai/settings", under: "ai", label: "AI" },
];

const MENU_PANEL = "absolute top-full z-30 mt-1 max-h-96 overflow-y-auto rounded border border-line-strong bg-bg py-1 text-fg shadow-lg";
const MENU_ITEM = "flex min-h-touch w-full items-center gap-2 px-3 text-left hover:bg-accent-soft";

function courseNav(courseId: string): (NavItem & { path: string })[] {
  const base = `/admin/courses/${courseId}`;
  return COURSE_TABS.map((tab) => ({ key: tab.path, path: tab.path, label: tab.label, href: `${base}/${tab.path}`, under: `${base}/${tab.under ?? tab.path}` }));
}

function outsideNav(isOwner: boolean): NavItem[] {
  const item = (key: string, label: string, href: string): NavItem => ({ key, label, href, under: href });
  return [
    item("courses", "강좌", "/admin/courses"),
    item("library", "라이브러리", "/admin/library"),
    // 교사 계정 관리와 학교 전체 AI 설정은 관리 교사에게만 보인다(화면·API 모두 owner 가드, ADR 0016·0024)
    ...(isOwner ? [item("teachers", "교사 계정", "/admin/teachers"), item("ai", "학교 전체 AI", "/admin/ai/global")] : []),
    item("audit", "감사 기록", "/admin/audit"),
    item("account", "내 계정", "/admin/account"),
  ];
}

/** 첫 줄의 강좌 이름. 학년도별(최근이 위)로 고르고, 보던 탭의 첫 화면으로 간다. */
function CoursePicker({ current, courses, tabPath }: { current: ShellCourse; courses: ShellCourse[]; tabPath: string }) {
  const { open, setOpen, close, onKeyDown, rootRef, buttonRef, listRef } = useMenu();
  const hydrated = useHydrated();
  const years = [...new Set(courses.map((course) => course.year))]; // 서버가 최근 학년도부터 준다
  return (
    <div ref={rootRef} className="relative -ml-2 min-w-0" onKeyDown={onKeyDown}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} disabled={!hydrated} onClick={() => setOpen((value) => !value)} className={`${BAND_BUTTON} max-w-full`}>
        <span className="truncate font-semibold">{current.label}</span>
        <span className="sr-only">, 강좌 바꾸기</span>
        <ChevronDown aria-hidden className="size-4 shrink-0" />
      </button>
      {open && (
        <div ref={listRef} role="menu" aria-label="강좌 바꾸기" className={`${MENU_PANEL} left-0 w-72`}>
          {years.map((year) => (
            <div key={year} role="group" aria-label={`${year}학년도`}>
              <p aria-hidden className="px-3 py-1 text-head text-fg-muted">
                {year}학년도
              </p>
              {courses
                .filter((course) => course.year === year)
                .map((course) => {
                  const here = course.id === current.id;
                  return (
                    <GuardedLink
                      key={course.id}
                      href={`/admin/courses/${course.id}/${tabPath}`}
                      role="menuitem"
                      tabIndex={-1}
                      aria-current={here || undefined}
                      onClick={close}
                      className={`${MENU_ITEM} ${here ? "font-semibold" : ""}`}
                    >
                      <Check aria-hidden className={`size-4 shrink-0 ${here ? "" : "invisible"}`} />
                      <span className="min-w-0 break-keep break-words">{course.label}</span>
                    </GuardedLink>
                  );
                })}
            </div>
          ))}
          <GuardedLink href="/admin/courses" role="menuitem" tabIndex={-1} onClick={close} className={`${MENU_ITEM} border-t border-line`}>
            강좌 목록
          </GuardedLink>
        </div>
      )}
    </div>
  );
}

/** 강좌 안에서 강좌 밖의 메뉴와 지금 계정을 담는다. */
function ManageMenu({ items, account }: { items: NavItem[]; account: string }) {
  const { open, setOpen, close, onKeyDown, rootRef, buttonRef, listRef } = useMenu();
  const hydrated = useHydrated();
  return (
    <div ref={rootRef} className="relative" onKeyDown={onKeyDown}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} disabled={!hydrated} onClick={() => setOpen((value) => !value)} className={BAND_BUTTON}>
        관리
        <ChevronDown aria-hidden className="size-4" />
      </button>
      {open && (
        <div className={`${MENU_PANEL} right-0 w-64`}>
          <p className="break-all border-b border-line px-3 py-2 text-head font-normal text-fg-muted">{account}</p>
          <div ref={listRef} role="menu" aria-label="관리">
            {items.map((item) => (
              <GuardedLink key={item.key} href={item.href} role="menuitem" tabIndex={-1} onClick={close} className={MENU_ITEM}>
                {item.label}
              </GuardedLink>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function TeacherShell({ email, isOwner, courses, children }: { email: string; isOwner: boolean; courses: ShellCourse[]; children: React.ReactNode }) {
  const pathname = usePathname();
  const courseId = /^\/admin\/courses\/([^/]+)/.exec(pathname)?.[1];
  const current = courses.find((course) => course.id === courseId);
  const outside = outsideNav(isOwner);
  const inside = current ? courseNav(current.id) : null;
  const account = `${email} · ${isOwner ? "관리 교사" : "교사"}`;

  return (
    <AppShell
      title={
        current && inside ? (
          <CoursePicker current={current} courses={courses} tabPath={inside.find((tab) => isNavActive(tab, pathname))?.path ?? COURSE_TABS[0].path} />
        ) : (
          <GuardedLink href="/admin" className={`${BAND_BUTTON} -ml-2 font-semibold`}>
            교사 관리자
          </GuardedLink>
        )
      }
      nav={inside ?? outside}
      logoutTo="/admin/login"
      headerEnd={
        <>
          {/* 공용 기기에서 누구의 화면인지 보인다. 강좌 안에서는 「관리」에 있다. */}
          {current ? <ManageMenu items={outside} account={account} /> : <p className="max-w-96 truncate text-head font-normal max-md:hidden">{account}</p>}
          <NotificationBell />
        </>
      }
    >
      {children}
    </AppShell>
  );
}
