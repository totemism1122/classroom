"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { staleRead, subscribeWrites, TEACHER_WRITES } from "@/lib/student-writes";

/**
 * 뒤로 가기로 되살아난 옛 화면(Next의 화면 캐시)이나 저장이 가는 중에 옮겨 온 화면이면 한 번 다시 읽는다(이슈 341). 아무것도 그리지 않는다.
 * 붙을 때 한 번만 따진다: 이 화면에서 한 저장은 화면이 스스로 반영하므로 다시 읽지 않는다.
 */
export function RefreshStaleRead({ courseId, readId }: { courseId: string; readId: string }) {
  const router = useRouter();

  useEffect(() => {
    let off: (() => void) | undefined;
    const settle = (): boolean => {
      const stale = staleRead(TEACHER_WRITES, courseId, readId);
      if (stale === null) return false; // 가는 중: 끝나면 다시 본다
      if (!stale) return true;
      // 인터넷이 끊긴 채 읽으면 브라우저 오류 화면이 된다. 돌아온 뒤에 읽는다.
      if (!navigator.onLine) return false;
      router.refresh();
      return true;
    };
    if (!settle()) {
      const again = () => settle() && off!();
      const unsubscribe = subscribeWrites(again);
      window.addEventListener("online", again);
      off = () => {
        unsubscribe();
        window.removeEventListener("online", again);
      };
    }
    return () => off?.();
  }, [courseId, readId, router]);

  return null;
}
