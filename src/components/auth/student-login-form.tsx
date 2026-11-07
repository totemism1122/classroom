"use client";

import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { postJson, type ApiResult } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { studentLoginFailureMessage } from "@/lib/auth-messages";
import { CODE_LENGTH } from "@/modules/auth/code-format";
import { codeEntryProblem, formatCodeInput, nextAutoSubmit } from "@/lib/code-input";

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
  const hydrated = useHydrated(); // 서버 렌더된 "다른 학생으로 로그인" 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)
  const inputRef = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const cancelled = useRef(false);
  const attempt = useRef<Promise<RememberResult> | null>(null);
  // 중복 제출 방지: 요청 중에는 자동 제출·Enter·버튼 모두 무시한다(상태는 렌더 사이에 낡을 수 있어 ref로 본다).
  const inFlight = useRef(false);
  // 자동 제출 무장: 입력을 8자 미만으로 고쳐야 다시 켜진다(실패한 값을 같은 채로 반복 제출하지 않는다).
  const armed = useRef(true);
  // 확인이 끝나면 화면이 입력 폼으로 바뀌며 "다른 학생으로 로그인" 버튼이 아래로 밀린다. 포인터(손가락)가 버튼을 누르고 있는 사이에 밀리면 뗄 때의 대상이 달라
  // click이 일어나지 않고 눌림이 사라진다(이슈 #78). 누르고 있는 동안은 전환을 미루고 뗀 뒤에 한다.
  const pressing = useRef(false);
  const formWaiting = useRef(false);

  useEffect(() => {
    cancelled.current = false;
    if (started.current) return; // 개발 모드의 이중 실행에서 remember를 두 번 부르지 않는다(회전 경쟁, ADR 0013)
    started.current = true;
    const request = postJson<{ courseId: string }>("/api/auth/remember");
    attempt.current = request;
    void request.then((result) => {
      if (cancelled.current) return;
      if (result.ok) router.replace(`/courses/${encodeURIComponent(result.data.courseId)}?notice=auto-login`);
      else if (pressing.current) formWaiting.current = true;
      else setPhase("form");
    });
    // 화면을 떠난 뒤(언마운트)에 늦게 온 성공 응답으로 이동하지 않는다. 개발 모드의 이중 실행은 위에서 cancelled를 되돌려 받는다.
    return () => {
      cancelled.current = true;
    };
  }, [router]);

  const send = async (value: string) => {
    if (inFlight.current) return;
    const problem = codeEntryProblem(value);
    if (problem) {
      setError(problem);
      inputRef.current?.focus();
      return;
    }
    inFlight.current = true;
    armed.current = false;
    setError(null);
    setPending(true);
    const result = await postJson<{ courseId: string; remember: boolean }>("/api/auth/student", { code: value, remember });
    if (!result.ok) {
      setError(studentLoginFailureMessage(result));
      inFlight.current = false;
      setPending(false);
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    // 기기 기억을 요청했지만 이 강좌가 쓰지 않으면(응답 remember:false) 강좌 홈에서 알려 준다. 이동이 끝날 때까지 inFlight·pending을 유지한다.
    const notice = remember && !result.data.remember ? "?notice=remember-off" : "";
    router.replace(`/courses/${encodeURIComponent(result.data.courseId)}${notice}`);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    void send(code);
  };

  // 형식이 맞는 8자가 되면 자동으로 제출한다(기획서 4.1, ADR 0015). 붙여넣기도 같은 경로다.
  const onCodeChange = (raw: string) => {
    const next = formatCodeInput(raw);
    setCode(next);
    const decision = nextAutoSubmit(next, armed.current);
    armed.current = decision.armed;
    if (decision.submit) void send(next);
    else if (next.length < CODE_LENGTH) setError(null); // 고치는 중이므로 지난 오류를 치운다
    else {
      const problem = codeEntryProblem(next);
      if (problem) setError(problem); // 형식이 틀린 8자는 보내지 않고 화면에서만 알린다
    }
  };

  // 공용 기기: 먼저 로그아웃(이 기기의 remember 폐기)을 부르고 새 코드를 받는다. 진행 중이던 remember 시도는 끝나기를 기다린 뒤 폐기한다.
  const switchStudent = async () => {
    cancelled.current = true;
    setPending(true);
    setError(null);
    await attempt.current?.catch(() => undefined);
    const loggedOut = await postJson("/api/auth/logout");
    setPending(false);
    // 로그아웃(remember 폐기)이 실패했으면 다른 학생이 이 기기로 들어올 수 있으므로 입력란을 열지 않고 오류를 보여 준다. 다시 누를 수 있다.
    if (!loggedOut.ok) {
      setError("로그아웃하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    setCode("");
    armed.current = true;
    setPhase("form");
  };

  const onPressStart = () => {
    pressing.current = true;
    const stop = new AbortController();
    const onPressEnd = () => {
      stop.abort();
      // click은 pointerup 직후 같은 입력에서 이어서 일어난다. 같은 틱에 바꾸면 click이 눌린 버튼에 닿지 못하므로 그 뒤로 미룬다.
      setTimeout(() => {
        pressing.current = false;
        if (!formWaiting.current) return;
        formWaiting.current = false;
        setPhase("form");
      }, 0);
    };
    window.addEventListener("pointerup", onPressEnd, { signal: stop.signal });
    window.addEventListener("pointercancel", onPressEnd, { signal: stop.signal });
  };

  if (phase === "checking") {
    return (
      <div className="flex flex-col gap-4">
        {error === null && (
          <p role="status" className="flex items-center gap-2 text-fg-muted">
            <LoaderCircle aria-hidden className="size-5 animate-spin motion-reduce:animate-none" />
            이 기기에 저장된 로그인을 확인하는 중입니다.
          </p>
        )}
        <p role="alert" className={error ? "font-semibold text-danger" : "sr-only"}>
          {error ?? ""}
        </p>
        <SwitchButton onClick={switchStudent} onPressStart={onPressStart} disabled={pending || !hydrated} />
      </div>
    );
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <label className="flex min-h-touch items-center gap-3">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} className="size-6 shrink-0 accent-accent" />
          이 기기 기억
        </label>
        <p className="text-head font-normal text-fg-muted">내 기기에서만 선택하세요. 학교 공용 기기에서는 선택하지 마세요. 코드를 입력하기 전에 골라 주세요.</p>
      </div>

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
          onChange={(event) => onCodeChange(event.target.value)}
          readOnly={pending}
          aria-readonly={pending}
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
          선생님께 받은 8자리 코드를 입력하세요. 8자가 되면 자동으로 들어갑니다. 붙여넣어도 됩니다.
        </p>
      </div>

      <p role="status" aria-live="polite" className="sr-only">
        {pending ? "확인 중입니다." : ""}
      </p>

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
        <SwitchButton onClick={switchStudent} disabled={pending || !hydrated} />
        <Link href="/admin/login" className="inline-flex min-h-touch items-center px-2 text-head font-normal text-fg-muted underline">
          교사 로그인
        </Link>
      </div>
    </form>
  );
}

function SwitchButton({ onClick, onPressStart, disabled }: { onClick: () => void; onPressStart?: () => void; disabled: boolean }) {
  return (
    <button type="button" onClick={onClick} onPointerDown={onPressStart} disabled={disabled} className="min-h-touch rounded px-2 text-head font-normal text-accent underline disabled:text-fg-muted">
      다른 학생으로 로그인
    </button>
  );
}
