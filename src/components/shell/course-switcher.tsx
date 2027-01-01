"use client";

import { Check, ChevronDown } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { postJson } from "@/lib/api-client";
import { confirmLeave } from "@/lib/leave-guard";
import { beginLeave, endLeave, readLeaving, runBeforeLogout, subscribeLeaving } from "@/lib/logout-hooks";
import { announceCourseSwitch } from "@/lib/session-channel";
import { useHydrated } from "@/lib/use-hydrated";
import type { LinkedCourse } from "@/modules/auth/course-switch";
import { BAND_BUTTON } from "./band";
import { useMenu } from "./use-menu";

// 상단의 과목 바꾸기(ADR 0038 3·6절). 묶인 과목이 있는 학생에게만 그린다. 고르는 것만으로 바뀌지 않게 단추로 여는 목록이다.
// 바꾸기 전에 기기에 보관한 변경을 마지막으로 보내고, 남거나 화면에만 있는 글이 있으면 묻는다. 바꾼 뒤에는 문서를 새로 읽는다(앞 과목 화면이 캐시에 남지 않게).
export function CourseSwitcher({ studentId, current, courses }: { studentId: string; current: LinkedCourse; courses: LinkedCourse[] }) {
  const { open, setOpen, close, onKeyDown, rootRef, buttonRef, listRef } = useMenu();
  const leaving = useSyncExternalStore(subscribeLeaving, readLeaving, () => null); // 로그아웃 중에는 바꾸지 않는다
  const hydrated = useHydrated();

  // 뒤로 가기가 앞 과목의 문서를 화면 캐시(bfcache)에서 되살리면 새로 읽는다. 자동 시험은 이 복원을 만들지 못한다.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => event.persisted && window.location.reload();
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  /** 바꾸지 않고 머문다. 단추가 다시 켜진 뒤 초점을 돌려준다. */
  const stay = () => {
    endLeave();
    requestAnimationFrame(() => buttonRef.current?.focus());
  };

  const choose = async (courseId: string) => {
    close();
    if (courseId === current.courseId || !confirmLeave() || !beginLeave("switch")) return;
    const warning = await runBeforeLogout("switch");
    if (warning && !window.confirm(`${warning}\n과목을 바꿀까요?`)) return stay();
    const result = await postJson("/api/me/course", { courseId }, { headers: { "X-Student-Id": studentId } });
    if (!result.ok) {
      // 로그인·묶음이 달라졌으면 새로 읽고, 연결·서버 오류면 쓰던 화면을 그대로 둔다.
      if ([401, 403, 409].includes(result.status)) {
        window.alert("과목을 바꾸지 못했습니다. 화면을 새로 고칩니다.");
        return window.location.reload();
      }
      window.alert("과목을 바꾸지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.");
      return stay();
    }
    announceCourseSwitch(courseId);
    window.location.replace(`/courses/${encodeURIComponent(courseId)}?notice=switched`);
  };

  return (
    <div ref={rootRef} className="relative shrink-0" onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        aria-label="과목 바꾸기"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={leaving !== null || !hydrated}
        onClick={() => setOpen((value) => !value)}
        className={`${BAND_BUTTON} border border-white text-cell`}
      >
        <span className="md:hidden">과목</span>
        <span className="hidden md:inline">과목 바꾸기</span>
        <ChevronDown aria-hidden className="size-4" />
      </button>
      {open && (
        <div ref={listRef} role="menu" aria-label="과목 바꾸기" className="absolute right-0 top-full z-30 mt-1 w-72 rounded border border-line-strong bg-bg py-1 text-fg shadow-lg max-md:fixed max-md:inset-x-2 max-md:top-12 max-md:w-auto">
          {[current, ...courses].map((course) => {
            const here = course.courseId === current.courseId;
            return (
              <button
                key={course.courseId}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-current={here || undefined}
                onClick={() => void choose(course.courseId)}
                className={`flex min-h-touch w-full items-center gap-2 px-3 text-left hover:bg-accent-soft ${here ? "font-semibold" : ""}`}
              >
                <Check aria-hidden className={`size-4 shrink-0 ${here ? "" : "invisible"}`} />
                <span className="min-w-0 break-keep break-words">{course.label}</span>
                {here && <span className="sr-only">(지금 과목)</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
