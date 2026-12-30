"use client";

import { Info } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { postJson } from "@/lib/api-client";
import { markScreenCacheDropped } from "@/lib/screen-cache";
import { useHydrated } from "@/lib/use-hydrated";
import type { NoticeKind } from "@/lib/notice-kinds";

// 로그인 직후 강좌 홈 위에 한 번 보여 주는 안내(종류는 src/lib/notice-kinds.ts). 자동 로그인·이미 로그인된 기기에는 "내가 아니에요"를 둔다(ADR 0013).

const MESSAGES: Record<NoticeKind, (studentNumber: number) => string> = {
  "auto-login": (n) => `${n}번 학생으로 들어왔습니다.`,
  "signed-in": (n) => `${n}번 학생으로 로그인되어 있습니다.`,
  "remember-off": () => "이 강좌는 기기 기억을 쓰지 않습니다. 다음에 들어올 때 코드를 다시 입력해 주세요.",
  switched: () => "과목을 바꿨습니다.",
};

export function LoginNotice({ kind, studentNumber }: { kind: NoticeKind; studentNumber: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const [visible, setVisible] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const hydrated = useHydrated(); // 서버 렌더된 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)

  if (!visible) return null;

  const askIdentity = kind === "auto-login" || kind === "signed-in"; // 누구 계정인지 확인이 필요한 안내

  // 안내를 닫으면 주소의 ?notice도 지운다(새로고침해도 다시 뜨지 않게).
  const dismiss = () => {
    setVisible(false);
    router.replace(pathname);
  };

  // 로그아웃은 이 기기의 remember도 폐기한다. 끝나면 로그인 화면으로 돌아가, 화면이 다시 remember를 시도해도 401이 된다.
  const notMe = async () => {
    setPending(true);
    setError(false);
    const result = await postJson("/api/auth/logout");
    if (!result.ok) {
      setPending(false);
      setError(true);
      return;
    }
    markScreenCacheDropped();
    router.replace("/login");
    router.refresh();
  };

  return (
    <section aria-label="안내" className="mb-6 flex flex-col gap-3 rounded border border-line bg-accent-soft p-4">
      <div role="status" className="flex items-start gap-3">
        <Info aria-hidden className="mt-1 size-5 shrink-0 text-accent" />
        <p>
          {MESSAGES[kind](studentNumber)}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {askIdentity && (
          <button
            type="button"
            onClick={notMe}
            disabled={pending || !hydrated}
            className="min-h-touch rounded border border-accent bg-bg px-4 font-semibold text-accent hover:bg-accent-soft disabled:text-fg-muted"
          >
            내가 아니에요
          </button>
        )}
        <button type="button" onClick={dismiss} disabled={!hydrated} className="min-h-touch rounded px-4 text-fg hover:bg-bg disabled:text-fg-muted">
          {askIdentity ? "맞아요" : "확인"}
        </button>
      </div>
      <p role="alert" className={error ? "text-danger" : "sr-only"}>
        {error ? "처리하지 못했습니다. 다시 시도해 주세요." : ""}
      </p>
    </section>
  );
}
