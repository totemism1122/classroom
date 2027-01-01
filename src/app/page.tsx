import { redirect } from "next/navigation";

// 첫 화면은 따로 두지 않고 학생 로그인으로 보낸다(ADR 0040 4절). 교사는 그 화면의 탭으로 간다.
export default function RootPage() {
  redirect("/login");
}
