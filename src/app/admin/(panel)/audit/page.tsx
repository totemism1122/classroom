import type { Metadata } from "next";
import { AuditPanel } from "@/components/admin/audit-panel";
import { queryAuditLogs } from "@/modules/audit/read";
import { courseLabel } from "@/lib/format";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { listCourses } from "@/modules/courses/courses";

export const metadata: Metadata = { title: "감사 기록" };

// 내 강좌만 읽는다(listCourses(teacherId), 절대 규칙 2). 기록 자체는 /api/admin/audit가 범위를 걸어 돌려준다(ADR 0023).
export default async function AuditPage() {
  const { teacherId, role } = await requireTeacherPage();
  const [initial, mine] = await Promise.all([queryAuditLogs({ teacherId, role }, new URLSearchParams()), listCourses(teacherId)]);
  const courses = mine.map((c) => ({ id: c.id, label: `${c.schoolYear.year} ${courseLabel(c)}` }));
  return <AuditPanel courses={courses} isOwner={role === "owner"} initial={initial} />;
}
