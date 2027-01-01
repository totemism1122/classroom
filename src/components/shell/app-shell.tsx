"use client";

import { LogOut } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { postJson } from "@/lib/api-client";
import { confirmLeave } from "@/lib/leave-guard";
import { beginLeave, endLeave, readLeaving, runBeforeLogout, subscribeLeaving } from "@/lib/logout-hooks";
import { markScreenCacheDropped, markSignedInScreen } from "@/lib/screen-cache";
import { announceSessionChange } from "@/lib/session-channel";
import { useHydrated } from "@/lib/use-hydrated";
import { BAND_BUTTON } from "./band";
import { GuardedLink } from "./guarded-link";

// 학생·교사 화면이 함께 쓰는 껍데기(ADR 0040 1·2절, ARCHITECTURE 6절).
// 첫 줄(48px)은 제목·번호와 이름·로그아웃이고 화면 위에 붙는다. 둘째 줄(48px)의 탭은 붙지 않고 스크롤하면 올라간다.

/**
 * under 아래의 모든 화면에서 선택 표시를 한다(없으면 href와 같을 때만).
 * mark는 말 뒤의 상태 표시(학생 탭의 자물쇠)로 링크 이름에 들어가므로 낭독기용 말을 함께 담는다.
 * note는 그 뒤의 작은 글자다. 낭독기는 읽지 않는다.
 */
export type NavItem = { key: string; label: string; href: string; under?: string; mark?: React.ReactNode; note?: React.ReactNode };

export const isNavActive = (item: Pick<NavItem, "href" | "under">, pathname: string) =>
  pathname === item.href || (item.under !== undefined && (pathname === item.under || pathname.startsWith(`${item.under}/`)));

type Props = {
  /** 첫 줄 왼쪽(강좌 이름, 강좌 고르기 등) */
  title: React.ReactNode;
  nav: NavItem[];
  /** 로그아웃 뒤 이동할 로그인 화면 */
  logoutTo: string;
  /** 첫 줄 오른쪽에서 로그아웃 앞에 놓는 요소(교사 화면의 알림, 학생 화면의 번호·이름). */
  headerEnd?: React.ReactNode;
  children: React.ReactNode;
};

/** 좁은 화면에서 탭 줄이 옆으로 밀릴 때 고른 탭을 보이는 자리로 옮긴다. 페이지는 밀지 않는다. */
function revealActive(bar: HTMLElement) {
  const active = bar.querySelector('[aria-current="page"]');
  if (!active) return;
  const view = bar.getBoundingClientRect();
  const tab = active.getBoundingClientRect();
  // 소수점 아래는 올린다: scrollLeft가 버리면(WebKit) 탭 끝이 1px 가까이 잘린다
  if (tab.left < view.left) bar.scrollLeft -= Math.ceil(view.left - tab.left);
  else if (tab.right > view.right) bar.scrollLeft += Math.ceil(tab.right - view.right);
}

export function AppShell({ title, nav, logoutTo, headerEnd, children }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const leaving = useSyncExternalStore(subscribeLeaving, readLeaving, () => null); // 로그아웃·과목 바꾸기 진행 중
  const [logoutError, setLogoutError] = useState(false);
  const hydrated = useHydrated(); // 서버 렌더된 로그아웃 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)
  const barRef = useRef<HTMLElement>(null);

  // 폭이나 표시(자물쇠 등)가 달라져도 다시 맞춘다(ResizeObserver는 붙일 때도 한 번 부른다).
  useLayoutEffect(() => {
    const bar = barRef.current!;
    const observer = new ResizeObserver(() => revealActive(bar));
    observer.observe(bar);
    observer.observe(bar.firstElementChild!);
    return () => observer.disconnect();
  }, [pathname]);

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

  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main-content" className="sr-only z-50 print:hidden rounded bg-bg px-4 py-2 text-accent focus:not-sr-only focus:fixed focus:left-2 focus:top-2">
        본문으로 건너뛰기
      </a>

      <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 bg-accent px-4 text-white print:hidden">
        <div className="flex min-w-0 items-center">{title}</div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {headerEnd}
          <button type="button" onClick={logout} disabled={leaving !== null || !hydrated} title="로그아웃" className={`${BAND_BUTTON} -mr-2`}>
            <LogOut aria-hidden className="size-5 shrink-0" />
            <span className="max-md:sr-only">로그아웃</span>
          </button>
        </div>
        <p role="alert" className={logoutError ? "absolute right-2 top-full mt-1 rounded border border-danger bg-bg px-3 py-1 text-head text-danger" : "sr-only"}>
          {logoutError ? "로그아웃하지 못했습니다. 다시 시도해 주세요." : ""}
        </p>
      </header>

      <nav ref={barRef} aria-label="주 메뉴" className="shrink-0 overflow-x-auto bg-accent px-2 text-white print:hidden">
        <ul className="flex h-12 w-max items-end gap-1">
          {nav.map((item) => {
            const active = isNavActive(item, pathname);
            return (
              <li key={item.key} className="shrink-0">
                <GuardedLink
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={`flex min-h-touch min-w-touch items-center justify-center gap-1 whitespace-nowrap rounded-t px-3 focus-visible:-outline-offset-2 ${
                    active ? "bg-white font-semibold text-accent" : "hover:bg-accent-hover focus-visible:outline-white"
                  }`}
                >
                  {item.label}
                  {item.mark}
                  {item.note && (
                    <span aria-hidden className="text-head font-normal empty:hidden">
                      {item.note}
                    </span>
                  )}
                </GuardedLink>
              </li>
            );
          })}
        </ul>
      </nav>

      <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-reading flex-1 px-4 py-6 outline-none md:px-6 lg:max-w-page print:max-w-none print:p-0">
        {children}
      </main>
    </div>
  );
}
