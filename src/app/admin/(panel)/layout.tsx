import { AppShell, type NavItem } from "@/components/shell/app-shell";
import { getTeacherContext } from "./teacher-context";

const NAV: NavItem[] = [
  { key: "home", label: "관리자 홈", icon: "home", href: "/admin" },
  { key: "courses", label: "강좌", icon: "courses" },
  { key: "teachers", label: "교사 계정", icon: "teachers" },
  { key: "audit", label: "감사 기록", icon: "audit" },
];

export default async function AdminPanelLayout({ children }: { children: React.ReactNode }) {
  const me = await getTeacherContext(); // 가드: 로그아웃·TOTP 전 상태면 /admin/login으로
  return (
    <AppShell title="교사 관리자" nav={NAV} account={{ primary: me.email, secondary: me.role === "owner" ? "관리 교사" : "교사" }} logoutTo="/admin/login">
      {children}
    </AppShell>
  );
}
