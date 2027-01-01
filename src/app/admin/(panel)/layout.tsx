import { TeacherShell } from "@/components/shell/teacher-shell";
import { courseLabel } from "@/lib/format";
import { listCourses } from "@/modules/courses/courses";
import { getTeacherContext } from "./teacher-context";

export default async function AdminPanelLayout({ children }: { children: React.ReactNode }) {
  const me = await getTeacherContext(); // 가드: 로그아웃·임시 비밀번호 교체 전이면 /admin/login으로
  const courses = await listCourses(me.teacherId); // 내 강좌만(teacherId 조건, 절대 규칙 2)
  return (
    <TeacherShell email={me.email} isOwner={me.role === "owner"} courses={courses.map((c) => ({ id: c.id, label: courseLabel(c), year: c.schoolYear.year }))}>
      {children}
    </TeacherShell>
  );
}
