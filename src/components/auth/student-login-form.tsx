"use client";

import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { postJson, type ApiResult } from "@/lib/api-client";
import { studentLoginFailureMessage } from "@/lib/auth-messages";
import { codeEntryProblem, formatCodeInput } from "@/lib/code-input";

type RememberResult = ApiResult<{ courseId: string }>;

// 학생 로그인 화면 (디자인 제안서 4.1). 화면이 열리면 먼저 이 기기의 remember로 자동 로그인을 시도한다(ADR 0013).
// 성공하면 강좌 홈으로 가서 "○번 학생으로 들어왔습니다 · 내가 아니에요"를 보여 준다. 실패하면(401) 코드 입력란을 연다.
export function StudentLoginForm() {
  const router = useRouter();
  const [phase, setPhase] = useState<"checking" | "form">("checking");
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const cancelled = useRef(false);
  const attempt = useRef<Promise<RememberResult> | null>(null);

  useEffect(() => {
    if (started.current) return; // 개발 모드의 이중 실행에서 remember를 두 번 부르지 않는다(회전 경쟁, ADR 0013)
    started.current = true;
    const request = postJson<{ courseId: string }>("/api/auth/remember");
    attempt.current = request;
    void request.then((result) => {
      if (cancelled.current) return;
      if (result.ok) router.replace(`/courses/${encodeURIComponent(result.data.courseId)}?notice=auto-login`);
      else setPhase("form");
    });
  }, [router]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const problem = codeEntryProblem(code);
    if (problem) {
      setError(problem);
      inputRef.current?.focus();
      return;
    }
    setError(null);
    setPending(true);
    const result = await postJson<{ courseId: string; remember: boolean }>("/api/auth/student", { code, remember });
    if (!result.ok) {
      setError(studentLoginFailureMessage(result));
      setPending(false);
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    // 기기 기억을 요청했지만 이 강좌가 쓰지 않으면(응답 remember:false) 강좌 홈에서 알려 준다. pending은 이동이 끝날 때까지 유지한다.
    const notice = remember && !result.data.remember ? "?notice=remember-off" : "";
    router.replace(`/courses/${encodeURIComponent(result.data.courseId)}${notice}`);
  };

  // 공용 기기: 먼저 로그아웃(이 기기의 remember 폐기)을 부르고 새 코드를 받는다. 진행 중이던 remember 시도는 끝나기를 기다린 뒤 폐기한다.
  const switchStudent = async () => {
    cancelled.current = true;
    setPending(true);
    await attempt.current?.catch(() => undefined);
    await postJson("/api/auth/logout");
    setCode("");
    setError(null);
    setPending(false);
    setPhase("form");
  };

  if (phase === "checking") {
    return (
      <div className="flex flex-col gap-4">
        <p role="status" className="flex items-center gap-2 text-fg-muted">
          <LoaderCircle aria-hidden className="size-5 animate-spin motion-reduce:animate-none" />
          이 기기에 저장된 로그인을 확인하는 중입니다.
        </p>
        <SwitchButton onClick={switchStudent} disabled={pending} />
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <label htmlFor="code" className="font-semibold">
          개별 코드
        </label>
        <input
          ref={inputRef}
          id="code"
          name="code"
          type="text"
          value={code}
          onChange={(event) => setCode(formatCodeInput(event.target.value))}
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          enterKeyHint="go"
          aria-describedby="code-help login-error"
          aria-invalid={error !== null}
          className="h-14 w-full rounded border border-line-strong bg-bg px-4 text-center font-mono text-2xl uppercase tracking-widest"
        />
        <p id="code-help" className="text-head font-normal text-fg-muted">
          선생님께 받은 8자리 코드를 입력하세요. 붙여넣어도 됩니다.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <label className="flex min-h-touch items-center gap-3">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} className="size-6 shrink-0 accent-accent" />
          이 기기 기억
        </label>
        <p className="text-head font-normal text-fg-muted">내 기기에서만 선택하세요. 학교 공용 기기에서는 선택하지 마세요.</p>
      </div>

      <p id="login-error" role="alert" className={error ? "font-semibold text-danger" : "sr-only"}>
        {error ?? ""}
      </p>

      <button
        type="submit"
        disabled={pending}
        className="min-h-touch w-full rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:bg-fg-muted"
      >
        {pending ? "확인하는 중" : "들어가기"}
      </button>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <SwitchButton onClick={switchStudent} disabled={pending} />
        <Link href="/admin/login" className="inline-flex min-h-touch items-center px-2 text-head font-normal text-fg-muted underline">
          교사 로그인
        </Link>
      </div>
    </form>
  );
}

function SwitchButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="min-h-touch rounded px-2 text-head font-normal text-accent underline disabled:text-fg-muted">
      다른 학생으로 로그인
    </button>
  );
}
