"use client";

import { useEffect, useState } from "react";
import { postJson } from "@/lib/api-client";
import { confirmLeave } from "@/lib/leave-guard";
import { runBeforeLogout } from "@/lib/logout-hooks";
import { announceCourseSwitch } from "@/lib/session-channel";
import { useHydrated } from "@/lib/use-hydrated";
import type { LinkedCourse } from "@/modules/auth/course-switch";

// 상단의 과목 바꾸기(ADR 0038 3·6절). 묶인 과목이 있는 학생에게만 그린다.
// 바꾸기 전에 기기에 보관한 변경을 마지막으로 보내고, 남거나 화면에만 있는 글이 있으면 묻는다. 바꾼 뒤에는 문서를 새로 읽는다(앞 과목 화면이 캐시에 남지 않게).
export function CourseSwitcher({ studentId, courses }: { studentId: string; courses: LinkedCourse[] }) {
  const [pending, setPending] = useState(false);
  const hydrated = useHydrated();

  // 뒤로 가기가 앞 과목의 문서를 그대로 되살리면(bfcache) 새로 읽는다.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => event.persisted && window.location.reload();
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  const choose = async (courseId: string) => {
    if (!confirmLeave()) return;
    setPending(true);
    const warning = await runBeforeLogout("switch");
    if (warning && !window.confirm(`${warning}\n과목을 바꿀까요?`)) return setPending(false);
    const result = await postJson("/api/me/course", { courseId }, { headers: { "X-Student-Id": studentId } });
    if (!result.ok) {
      window.alert("과목을 바꾸지 못했습니다. 새로 고친 뒤 다시 시도해 주세요.");
      window.location.reload();
      return;
    }
    announceCourseSwitch(courseId);
    window.location.replace(`/courses/${encodeURIComponent(courseId)}?notice=switched`);
  };

  return (
    <select
      aria-label="과목 바꾸기"
      value=""
      disabled={pending || !hydrated}
      onChange={(event) => void choose(event.target.value)}
      className="min-h-touch w-28 shrink-0 rounded border border-line-strong bg-bg px-2"
    >
      <option value="" disabled>
        과목 바꾸기
      </option>
      {courses.map((c) => (
        <option key={c.courseId} value={c.courseId}>
          {c.label}
        </option>
      ))}
    </select>
  );
}
