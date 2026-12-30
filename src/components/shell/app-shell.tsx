"use client";

import {
  BookOpen,
  Bot,
  ClipboardCheck,
  GraduationCap,
  House,
  Library,
  LogOut,
  Menu,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
  PencilLine,
  ScrollText,
  UserRound,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { postJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { confirmLeave } from "@/lib/leave-guard";
import { beginLeave, endLeave, readLeaving, runBeforeLogout, subscribeLeaving } from "@/lib/logout-hooks";
import { markScreenCacheDropped, markSignedInScreen } from "@/lib/screen-cache";
import { announceSessionChange } from "@/lib/session-channel";
import { GuardedLink } from "./guarded-link";
import { readSidebarPref, subscribeSidebarPref, writeSidebarPref } from "@/lib/sidebar-state";

// 학생·교사 화면이 함께 쓰는 껍데기(디자인 제안서 1·2절, ARCHITECTURE 6절).
// 펼침 240px · 접힘 64px 레일. 선택은 기기에 기억한다. 선택이 없으면 폭으로 정한다: 1024px 이상 펼침, 768~1023px 접힘.
// 767px 이하는 사이드바를 숨기고 상단 바의 햄버거로 서랍을 연다. 768~1023px에서 펼치면 본문을 밀지 않고 덮는다.
// 서버 렌더와 첫 화면이 같도록, 선택이 없을 때의 폭 차이는 JS가 아니라 CSS 분기점(md·lg)이 정한다.

const ICONS = {
  home: House,
  materials: BookOpen,
  problems: PencilLine,
  portfolio: NotebookPen,
  assessment: ClipboardCheck,
  courses: GraduationCap,
  teachers: Users,
  audit: ScrollText,
  library: Library,
  ai: Bot,
  account: UserRound,
} satisfies Record<string, LucideIcon>;

export type NavIcon = keyof typeof ICONS;
/** href가 없으면 아직 없는 메뉴(자리표시)다. prefix면 href 아래의 모든 화면에서 선택 표시를 한다(예: 강좌 목록과 그 명단). */
/** mark는 아이콘에 겹쳐 놓는 상태 표시(학생 메뉴의 자물쇠). 링크 이름에 들어가므로 낭독기용 말을 함께 담는다. */
/** note는 메뉴 말 옆의 작은 글자로 펼친 메뉴에서만 보인다. 낭독기는 읽지 않으니 같은 뜻을 mark에도 담는다. */
export type NavItem = { key: string; label: string; icon: NavIcon; href?: string; prefix?: boolean; mark?: React.ReactNode; note?: React.ReactNode };
/** shownInHeader면 상단에 같은 말이 있어 메뉴 아래의 것은 낭독기가 다시 읽지 않는다. 서랍이 열려 상단이 inert일 때는 읽는다. */
export type ShellAccount = { primary: string; secondary?: string; shownInHeader?: boolean };

type Props = {
  /** 상단 바 제목 (강좌명 등) */
  title: string;
  nav: NavItem[];
  account: ShellAccount;
  /** 로그아웃 뒤 이동할 로그인 화면 */
  logoutTo: string;
  /** 상단 바 오른쪽 끝에 놓는 요소(교사 화면의 알림, 학생 화면의 번호·이름). 없으면 비운다. */
  headerEnd?: React.ReactNode;
  children: React.ReactNode;
};

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

// 이벤트 시점의 실제 상태(선택이 없으면 화면 폭)를 뒤집는다.
function toggleSidebar() {
  const pref = readSidebarPref();
  const expanded = pref ? pref === "expanded" : window.matchMedia("(min-width: 1024px)").matches;
  writeSidebarPref(expanded ? "collapsed" : "expanded");
}

const isTypingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

export function AppShell({ title, nav, account, logoutTo, headerEnd, children }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const pref = useSyncExternalStore(subscribeSidebarPref, readSidebarPref, () => null);
  const isLarge = useMediaQuery("(min-width: 1024px)");
  const isMedium = useMediaQuery("(min-width: 768px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  // 전환 애니메이션은 사용자가 직접 접기·펼치기·서랍을 조작한 뒤에만 켠다. 저장된 선택이 첫 화면에서 적용될 때 펼친 모양에서 접히며 번쩍이지 않게 한다.
  const [animate, setAnimate] = useState(false);
  const leaving = useSyncExternalStore(subscribeLeaving, readLeaving, () => null); // 로그아웃·과목 바꾸기 진행 중
  const [logoutError, setLogoutError] = useState(false);
  const hydrated = useHydrated(); // 서버 렌더된 접기·메뉴·로그아웃 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)
  const hamburgerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  const expanded = pref ? pref === "expanded" : isLarge;
  // 767px 이하에서 열린 서랍은 모달이다: 배경은 inert, 초점은 서랍 안에서만 돈다. 폭이 넓어지면 일반 사이드바로 돌아간다.
  const modal = drawerOpen && !isMedium;
  const asideRef = useRef<HTMLElement>(null);
  const trapFocus = (event: React.KeyboardEvent) => {
    if (!modal || event.key !== "Tab") return;
    // 보이지 않는 요소(예: 767px 이하에서 숨은 접기 버튼)는 초점을 받지 못하므로 처음·마지막 판정에서 뺀다.
    const focusable = [...(asideRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled])") ?? [])].filter((el) => el.getClientRects().length > 0);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // 서랍이 열리면 닫기 버튼으로, 닫히면 햄버거로 초점을 옮긴다.
  useEffect(() => {
    if (drawerOpen) closeRef.current?.focus();
    else if (wasOpen.current) hamburgerRef.current?.focus();
    wasOpen.current = drawerOpen;
  }, [drawerOpen]);

  // 커밋 단계(useLayoutEffect)에서 등록한다. useEffect로 두면 사이드바가 화면에 붙은 뒤 25~130ms 동안 [ 가 무시된다(이슈 #24).
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
      // 키보드로 접기·펼치기: [ (768px 이상에서만. 입력 중에는 글자로 쓴다)
      if (event.key === "[" && !event.ctrlKey && !event.metaKey && !event.altKey && !isTypingTarget(event.target)) {
        if (window.matchMedia("(min-width: 768px)").matches) {
          setAnimate(true);
          toggleSidebar();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(markSignedInScreen, []);
  useEffect(() => endLeave, []); // 화면 안 이동으로 나간 뒤에 잠금이 남지 않게

  const logout = async () => {
    if (!confirmLeave()) return; // 사라지는 값(코드 쪽지 등)이 화면에 있으면 먼저 묻는다
    if (!beginLeave("logout")) return;
    setLogoutError(false);
    const warning = await runBeforeLogout(); // 기기에 보관한 변경의 마지막 전송. 못 보낸 것이 있으면 남기고 나갈지 묻는다.
    if (warning && !window.confirm(`${warning}\n로그아웃할까요?`)) return endLeave();
    const result = await postJson("/api/auth/logout");
    if (!result.ok) {
      endLeave();
      setLogoutError(true);
      return;
    }
    announceSessionChange();
    markScreenCacheDropped();
    router.replace(logoutTo);
    router.refresh();
  };

  // 접힌 레일에서는 글자를 시각적으로만 숨긴다(sr-only): 스크린리더에는 이름이 남는다.
  const labelHide = pref === "expanded" ? "" : pref === "collapsed" ? "md:sr-only" : "md:sr-only lg:not-sr-only";
  const railCenter = pref === "expanded" ? "" : pref === "collapsed" ? "md:justify-center" : "md:justify-center lg:justify-start";
  const asideWidth = pref === "expanded" ? "md:w-60" : pref === "collapsed" ? "md:w-16" : "md:w-16 lg:w-60";
  const spacerWidth = pref === "collapsed" ? "md:w-16" : "md:w-16 lg:w-60";
  const motion = animate ? "transition-[width,transform] duration-150 motion-reduce:transition-none" : "";
  const overlayShadow = pref === "expanded" ? "md:shadow-lg lg:shadow-none" : ""; // 768~1023px에서 펼친 사이드바는 본문 위에 뜬다

  return (
    <div className="flex min-h-dvh">
      <a
        href="#main-content"
        inert={modal || undefined}
        className="sr-only z-50 print:hidden rounded bg-bg px-4 py-2 text-accent focus:not-sr-only focus:fixed focus:left-2 focus:top-2"
      >
        본문으로 건너뛰기
      </a>

      <div aria-hidden className={`hidden shrink-0 md:block print:hidden ${animate ? "transition-[width] duration-150 motion-reduce:transition-none" : ""} ${spacerWidth}`} />

      {drawerOpen && <button type="button" tabIndex={-1} aria-label="메뉴 닫기" className="fixed inset-0 z-30 bg-fg/40 md:hidden print:hidden" onClick={() => setDrawerOpen(false)} />}

      <aside
        ref={asideRef}
        id="app-sidebar"
        aria-label="사이드바"
        role={modal ? "dialog" : undefined}
        aria-modal={modal || undefined}
        onKeyDown={trapFocus}
        className={`fixed inset-y-0 left-0 z-40 flex w-60 flex-col print:hidden border-r border-line bg-bg-subtle ${motion} md:translate-x-0 md:visible ${asideWidth} ${overlayShadow} ${
          drawerOpen ? "visible translate-x-0 shadow-lg" : "invisible -translate-x-full"
        }`}
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-2">
          <span className={`px-2 font-semibold text-accent ${labelHide}`}>classroom</span>
          <button
            type="button"
            onClick={() => {
              setAnimate(true);
              toggleSidebar();
            }}
            disabled={!hydrated}
            aria-controls="app-sidebar"
            aria-expanded={expanded}
            aria-label={expanded ? "사이드바 접기" : "사이드바 펼치기"}
            title={expanded ? "사이드바 접기 ( [ )" : "사이드바 펼치기 ( [ )"}
            className="hidden min-h-touch min-w-touch items-center justify-center rounded text-fg hover:bg-accent-soft md:inline-flex"
          >
            {expanded ? <PanelLeftClose aria-hidden className="size-5" /> : <PanelLeftOpen aria-hidden className="size-5" />}
          </button>
          <button
            ref={closeRef}
            type="button"
            onClick={() => setDrawerOpen(false)}
            className="inline-flex min-h-touch items-center gap-2 rounded px-3 text-fg hover:bg-accent-soft md:hidden"
          >
            <X aria-hidden className="size-5" />
            닫기
          </button>
        </div>

        <nav aria-label="주 메뉴" className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <ul className="flex flex-col gap-1">
            {nav.map((item) => {
              const Icon = ICONS[item.icon];
              const active = item.href !== undefined && (pathname === item.href || (item.prefix === true && pathname.startsWith(`${item.href}/`)));
              const base = `flex min-h-touch items-center gap-3 rounded border-l-4 px-3 ${railCenter}`;
              return (
                <li key={item.key}>
                  {item.href === undefined ? (
                    <span aria-disabled="true" title="준비 중" className={`${base} cursor-not-allowed border-transparent text-fg-muted`}>
                      <Icon aria-hidden className="size-5 shrink-0" />
                      <span className={labelHide}>
                        {item.label}
                        <span className="ml-2 text-head font-normal">준비 중</span>
                      </span>
                    </span>
                  ) : (
                    <GuardedLink
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      title={item.label}
                      onClick={() => setDrawerOpen(false)}
                      className={`${base} ${active ? "border-accent bg-accent-soft font-semibold text-accent" : "border-transparent text-fg hover:bg-accent-soft"}`}
                    >
                      <span className={labelHide}>{item.label}</span>
                      {item.note && (
                        <span aria-hidden className={`ml-auto text-head font-normal text-fg-muted ${labelHide}`}>
                          {item.note}
                        </span>
                      )}
                      {/* 보이기는 아이콘이 앞, 링크 이름은 메뉴 말 뒤에 표시의 말이 오게 DOM은 뒤에 둔다. */}
                      <span className="relative order-first shrink-0">
                        <Icon aria-hidden className="size-5" />
                        {item.mark}
                      </span>
                    </GuardedLink>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="shrink-0 border-t border-line p-2">
          <p aria-hidden={(account.shownInHeader && !modal) || undefined} className={`px-3 py-1 ${labelHide}`}>
            <span className="block truncate text-cell font-semibold">{account.primary}</span>
            {account.secondary && <span className="block truncate text-head font-normal text-fg-muted">{account.secondary}</span>}
          </p>
          <button
            type="button"
            onClick={logout}
            disabled={leaving !== null || !hydrated}
            title="로그아웃"
            className={`flex min-h-touch w-full items-center gap-3 rounded border-l-4 border-transparent px-3 text-fg hover:bg-accent-soft disabled:text-fg-muted ${railCenter}`}
          >
            <LogOut aria-hidden className="size-5 shrink-0" />
            <span className={labelHide}>로그아웃</span>
          </button>
          <p role="alert" className={`px-3 text-head font-normal text-danger ${logoutError ? "" : "sr-only"}`}>
            {logoutError ? "로그아웃하지 못했습니다. 다시 시도해 주세요." : ""}
          </p>
        </div>
      </aside>

      <div inert={modal || undefined} className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-12 print:hidden shrink-0 items-center gap-2 border-b border-line bg-bg px-4">
          <button
            ref={hamburgerRef}
            type="button"
            onClick={() => {
              setAnimate(true);
              setDrawerOpen(true);
            }}
            disabled={!hydrated}
            aria-controls="app-sidebar"
            aria-expanded={drawerOpen}
            className="-ml-3 inline-flex min-h-touch shrink-0 items-center gap-2 whitespace-nowrap rounded px-3 text-fg hover:bg-accent-soft md:hidden"
          >
            <Menu aria-hidden className="size-5" />
            메뉴
          </button>
          <p className="min-w-0 truncate font-semibold">{title}</p>
          {headerEnd}
        </header>
        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-reading flex-1 px-4 py-6 outline-none md:px-6 lg:max-w-page print:max-w-none print:p-0">
          {children}
        </main>
      </div>
    </div>
  );
}
