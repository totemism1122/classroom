import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { TeacherLoginForm } from "@/components/auth/teacher-login-form";

export const metadata: Metadata = { title: "교사 로그인" };

export default function TeacherLoginPage() {
  return (
    <AuthCard screen="teacher">
      <TeacherLoginForm />
    </AuthCard>
  );
}
