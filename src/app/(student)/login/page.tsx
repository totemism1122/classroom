import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { StudentLoginForm } from "@/components/auth/student-login-form";

export const metadata: Metadata = { title: "학생 로그인" };

export default function StudentLoginPage() {
  return (
    <AuthCard title="학생 로그인">
      <StudentLoginForm />
    </AuthCard>
  );
}
