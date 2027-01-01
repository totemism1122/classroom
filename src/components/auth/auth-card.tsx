import Link from "next/link";

// 로그인 화면(ADR 0040 4절): accent 바탕 가운데의 흰 카드와 그 위의 학생·교사 탭. 탭은 두 화면을 오가는 링크다.
// 가운데 정렬은 min-height와 여백으로 한다: 화면이 카드보다 낮으면(화상 키보드) 문서가 늘어나 위쪽까지 스크롤로 닿는다.
const SCREENS = {
  student: { tab: "학생", href: "/login", heading: "학생 로그인" },
  teacher: { tab: "교사", href: "/admin/login", heading: "교사 로그인" },
} as const;

export function AuthCard({ screen, children }: { screen: keyof typeof SCREENS; children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-accent px-4 py-8">
      <div className="w-full max-w-md">
        <nav aria-label="로그인 종류">
          <ul className="flex gap-1">
            {Object.entries(SCREENS).map(([key, item]) => (
              <li key={key} className="flex-1">
                <Link
                  href={item.href}
                  aria-current={key === screen ? "page" : undefined}
                  className={`flex min-h-touch items-center justify-center rounded-t focus-visible:-outline-offset-2 ${
                    key === screen ? "bg-bg font-semibold text-accent" : "text-white hover:bg-accent-hover focus-visible:outline-white"
                  }`}
                >
                  {item.tab}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        {/* 고른 탭 쪽 모서리는 탭과 이어지고 반대쪽만 둥글다 */}
        <div className={`rounded-b bg-bg p-6 ${screen === "student" ? "rounded-tr" : "rounded-tl"}`}>
          <p className="font-semibold text-accent">classroom</p>
          <h1 className="mb-6 mt-1 text-2xl font-semibold">{SCREENS[screen].heading}</h1>
          {children}
        </div>
      </div>
    </main>
  );
}
