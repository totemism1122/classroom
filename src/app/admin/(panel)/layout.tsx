import { NotificationBell } from "@/components/admin/notification-bell";
import { AppShell, type NavItem } from "@/components/shell/app-shell";
import { getTeacherContext } from "./teacher-context";

export default async function AdminPanelLayout({ children }: { children: React.ReactNode }) {
  const me = await getTeacherContext(); // 가드: 로그아웃·임시 비밀번호 교체 전이면 /admin/login으로
  const nav: NavItem[] = [
    { key: "home", label: "관리자 홈", icon: "home", href: "/admin" },
    { key: "courses", label: "강좌", icon: "courses", href: "/admin/courses", prefix: true },
    { key: "library", label: "라이브러리", icon: "library", href: "/admin/library", prefix: true },
    // 교사 계정 관리는 owner에게만 보인다(화면·API 모두 owner 가드, ADR 0016)
    ...(me.role === "owner" ? [{ key: "teachers", label: "교사 계정", icon: "teachers", href: "/admin/teachers" } satisfies NavItem] : []),
    // 학교 전체 AI 설정은 owner에게만 보인다(화면·API 모두 owner 가드, ADR 0024)
    ...(me.role === "owner" ? [{ key: "ai", label: "학교 전체 AI", icon: "ai", href: "/admin/ai/global" } satisfies NavItem] : []),
    { key: "audit", label: "감사 기록", icon: "audit", href: "/admin/audit" },
    { key: "account", label: "내 계정", icon: "account", href: "/admin/account" },
  ];
  return (
    <AppShell title="교사 관리자" nav={nav} account={{ primary: me.email, secondary: me.role === "owner" ? "관리 교사" : "교사" }} logoutTo="/admin/login" headerEnd={<NotificationBell />}>
      {children}
    </AppShell>
  );
}
