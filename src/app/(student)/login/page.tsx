import type { Metadata } from "next";
import { PrivacyLink } from "@/components/shell/privacy-link";
import { AuthCard } from "@/components/auth/auth-card";
import { StudentLoginForm } from "@/components/auth/student-login-form";
import { redirectSignedInStudent } from "@/modules/auth/page-guards";

export const metadata: Metadata = { title: "학생 로그인" };

export default async function StudentLoginPage() {
  await redirectSignedInStudent(); // 이미 로그인한 학생은 자기 강좌 홈으로
  return (
    <AuthCard screen="student">
      <StudentLoginForm />
      <PrivacyLink />
    </AuthCard>
  );
}
