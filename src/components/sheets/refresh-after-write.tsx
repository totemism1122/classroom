"use client";

import { useRouter } from "next/navigation";
import { useEffect, useSyncExternalStore } from "react";
import { subscribeWrites, takeUnseenWrites, writeState } from "@/lib/student-writes";

/** 이 화면이 그려진 뒤(또는 뒤로 가기로 되살아난 옛 화면)에 쓴 표가 있으면 한 번 다시 읽는다. 저장이 가는 중이면 끝난 뒤에. 아무것도 그리지 않는다. */
export function RefreshAfterWrite({ studentId, courseId, screen }: { studentId: string; courseId: string; screen: string }) {
  const router = useRouter();
  const state = useSyncExternalStore(subscribeWrites, () => writeState(studentId, courseId), () => "0:0");

  useEffect(() => {
    // 인터넷이 끊긴 채 읽으면 브라우저 오류 화면이 된다. 본 것으로 적지 않고 돌아온 뒤에 다시 본다.
    const check = () => {
      if (navigator.onLine && takeUnseenWrites(studentId, courseId, screen)) router.refresh();
    };
    check();
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [studentId, courseId, screen, state, router]);

  return null;
}
