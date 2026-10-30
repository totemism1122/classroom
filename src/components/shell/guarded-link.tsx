"use client";

import Link from "next/link";
import { confirmLeave } from "@/lib/leave-guard";

// 앱 안의 링크 하나로 통일한 이동 확인: 화면에 사라지는 값(코드 쪽지, 임시 비밀번호)이 있으면 떠나기 전에 묻고, 거절하면 이동하지 않는다.
// 셸의 메뉴와 화면 안의 링크가 모두 이것을 쓴다(ADR 0016).
export function GuardedLink({ onClick, ...props }: React.ComponentProps<typeof Link>) {
  return (
    <Link
      {...props}
      onClick={(event) => {
        if (!confirmLeave()) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
      }}
    />
  );
}
