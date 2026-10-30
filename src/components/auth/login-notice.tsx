"use client";

import { Info } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { postJson } from "@/lib/api-client";

// 로그인 직후 강좌 홈 위에 한 번 보여 주는 안내. 종류는 서버 페이지가 쿼리(notice)에서 골라 넘긴다.
// - auto-login: 이 기기에 남은 remember로 자동 로그인됐다. 공용 기기에서 다른 학생의 계정으로 들어온 것일 수 있으므로 "내가 아니에요"를 둔다(ADR 0013).
// - remember-off: "이 기기 기억"을 골랐지만 이 강좌는 쓰지 않는다.
export type NoticeKind = "auto-login" | "remember-off";

export function LoginNotice({ kind, studentNumber }: { kind: NoticeKind; studentNumber: number }) {
  const router = useRouter();
  const [visible, setVisible] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  if (!visible) return null;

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
    router.replace("/login");
    router.refresh();
  };

  return (
    <section aria-label="안내" className="mb-6 flex flex-col gap-3 rounded border border-line bg-accent-soft p-4">
      <div role="status" className="flex items-start gap-3">
        <Info aria-hidden className="mt-1 size-5 shrink-0 text-accent" />
        <p>
          {kind === "auto-login" ? `${studentNumber}번 학생으로 들어왔습니다.` : "이 강좌는 기기 기억을 쓰지 않습니다. 다음에 들어올 때 코드를 다시 입력해 주세요."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {kind === "auto-login" && (
          <button
            type="button"
            onClick={notMe}
            disabled={pending}
            className="min-h-touch rounded border border-accent bg-bg px-4 font-semibold text-accent hover:bg-accent-soft disabled:text-fg-muted"
          >
            내가 아니에요
          </button>
        )}
        <button type="button" onClick={() => setVisible(false)} className="min-h-touch rounded px-4 text-fg hover:bg-bg">
          {kind === "auto-login" ? "맞아요" : "확인"}
        </button>
      </div>
      <p role="alert" className={error ? "text-danger" : "sr-only"}>
        {error ? "처리하지 못했습니다. 다시 시도해 주세요." : ""}
      </p>
    </section>
  );
}
