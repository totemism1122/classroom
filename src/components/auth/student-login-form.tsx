"use client";

import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ReloadPendingNotice } from "@/components/auth/reload-pending-notice";
import { postJson, type ApiResult } from "@/lib/api-client";
import { announceSessionChange } from "@/lib/session-channel";
import { reloadIfSignedInScreenCached, useReloadPending } from "@/lib/screen-cache";
import { useHydrated } from "@/lib/use-hydrated";
import { studentLoginFailureMessage } from "@/lib/auth-messages";
import { CODE_LENGTH } from "@/modules/auth/code-format";
import { codeEntryProblem, formatCodeInput, nextAutoSubmit } from "@/lib/code-input";

type RememberResult = ApiResult<{ courseId: string }>;

// 학생 로그인 화면 (디자인 제안서 4.1). 화면이 열리면 먼저 이 기기의 remember로 자동 로그인을 시도한다(ADR 0013).
// 들어갈 때는 문서를 새로 읽는다(enter): 앞서 쓰던 학생의 화면이 화면 캐시에 남아 뒤로 가기에 보이면 안 된다(이슈 292, 공용 기기).
// 성공하면 강좌 홈으로 가서 "○번 학생으로 들어왔습니다 · 내가 아니에요"를 보여 준다. 실패하면(401) 코드 입력란을 연다.
/** 강좌 홈으로 들어간다. router 이동은 화면 캐시(앞 학생의 이름·글)를 남기므로 문서를 바꾼다. */
const enter = (courseId: string, notice: string) => window.location.replace(`/courses/${encodeURIComponent(courseId)}${notice}`);

export function StudentLoginForm() {
  const [phase, setPhase] = useState<"checking" | "form">("checking");
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const reloading = useReloadPending(); // 새로 읽히기 전에는 이 문서에서 아무것도 시작하지 않는다
  const hydrated = useHydrated(); // 서버 렌더된 "다른 학생으로 로그인" 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)
  const inputRef = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const cancelled = useRef(false);
  const attempt = useRef<Promise<RememberResult> | null>(null);
  // 중복 제출 방지: 요청 중에는 자동 제출·Enter·버튼 모두 무시한다(상태는 렌더 사이에 낡을 수 있어 ref로 본다).
  const inFlight = useRef(false);
  // 자동 제출 무장: 입력을 8자 미만으로 고쳐야 다시 켜진다(실패한 값을 같은 채로 반복 제출하지 않는다).
  const armed = useRef(true);
  useEffect(() => {
    cancelled.current = false;
    if (started.current) return; // 개발 모드의 이중 실행에서 remember를 두 번 부르지 않는다(회전 경쟁, ADR 0013)
    // remember보다 먼저: 새로 읽기에 끊긴 remember 요청은 토큰만 바꾸고 새 쿠키를 잃을 수 있다(ADR 0013)
    if (reloadIfSignedInScreenCached()) return;
    started.current = true;
    const request = postJson<{ courseId: string }>("/api/auth/remember");
    attempt.current = request;
    void request.then((result) => {
      if (cancelled.current) return;
      if (result.ok) enter(result.data.courseId, "?notice=auto-login");
      else setPhase("form");
    });
    // 화면을 떠난 뒤(언마운트)에 늦게 온 성공 응답으로 이동하지 않는다. 개발 모드의 이중 실행은 위에서 cancelled를 되돌려 받는다.
    return () => {
      cancelled.current = true;
    };
  }, []);

  // 이 문서가 뒤로·앞으로 가기 캐시에서 되살아나면 메모리에 앞 학생의 화면이 남아 있을 수 있어 새로 읽는다.
  useEffect(() => {
    const reload = (event: PageTransitionEvent) => event.persisted && window.location.reload();
    window.addEventListener("pageshow", reload);
    return () => window.removeEventListener("pageshow", reload);
  }, []);

  // 입력란은 확인 중에 숨겨져 있어 autoFocus가 듣지 않는다. 폼으로 바뀌면 입력란에 포커스를 준다.
  useEffect(() => {
    if (phase === "form" && hydrated) inputRef.current?.focus();
  }, [phase, hydrated]);

  const send = async (value: string) => {
    // 확인 중에는 입력 영역이 보이지 않지만(invisible) 제출도 막는다: remember 확인·로그아웃(폐기) 전에 코드로 들어가면 안 된다.
    if (inFlight.current || phase !== "form") return;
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
    announceSessionChange(); // 다른 탭의 옛 학생 화면을 새로 고치게 한다
    enter(result.data.courseId, notice);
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
    // 로그아웃(remember 폐기)이 실패했으면 다른 학생이 이 기기로 들어올 수 있으므로, 확인 중(checking)이던 화면은 입력란을 열지 않고 오류를 보여 준다.
    // 이미 열린 폼에서 누른 경우는 입력란을 그대로 두고 오류만 보여 준다. 어느 쪽이든 다시 누를 수 있다.
    if (!loggedOut.ok) {
      setError("로그아웃하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    announceSessionChange();
    setCode("");
    armed.current = true;
    setPhase("form");
  };

  // "확인 중"과 입력 폼은 한 트리다. 입력 영역은 확인 중에도 invisible로 자리를 잡아 "다른 학생으로 로그인" 버튼이 같은 요소·같은 좌표에 머문다(이슈 #78).
  // 전환 때 버튼이 아래로 밀리거나 새로 만들어지면, 누르는 도중(눌림과 뗌 사이)에 전환된 눌림은 뗄 때의 대상이 달라 click이 일어나지 않고 사라진다.
  // 서버 HTML(하이드레이션 전)에는 <form>과 name 있는 입력이 없다: CSS·JS가 실패한 채 Enter를 누르면 코드 평문이 문서 POST로 /login에 실린다.
  // 그래서 하이드레이션 전에는 같은 크기의 자리 표시 요소(div·span)만 두고, 하이드레이션 뒤에 진짜 컨트롤로 바꾼다. 버튼은 이 영역 밖이라 영향이 없다.
  const checking = phase === "checking";
  const Row = hydrated ? "label" : "div";
  const fields = (
    <>
      <div className="flex flex-col gap-1">
        <Row className="flex min-h-touch items-center gap-3">
          {hydrated ? (
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} className="size-6 shrink-0 accent-accent" />
          ) : (
            <span className="size-6 shrink-0" />
          )}
          이 기기 기억
        </Row>
        <p className="text-head font-normal text-fg-muted">내 기기에서만 선택하세요. 학교 공용 기기에서는 선택하지 마세요. 코드를 입력하기 전에 골라 주세요.</p>
      </div>

      <div className="flex flex-col gap-2">
        {hydrated ? (
          <label htmlFor="code" className="font-semibold">
            개별 코드
          </label>
        ) : (
          <span className="font-semibold">개별 코드</span>
        )}
        {hydrated ? (
          <input
            ref={inputRef}
            id="code"
            name="code"
            type="text"
            value={code}
            onChange={(event) => onCodeChange(event.target.value)}
            readOnly={pending}
            aria-readonly={pending}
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
        ) : (
          <div className="h-14 w-full rounded border border-line-strong bg-bg px-4" />
        )}
        <p id="code-help" className="text-head font-normal text-fg-muted">
          선생님께 받은 8자리 코드를 입력하세요. 8자가 되면 자동으로 들어갑니다. 붙여넣어도 됩니다.
        </p>
      </div>

      <p role="status" aria-live="polite" className="sr-only">
        {pending && !checking ? "확인 중입니다." : ""}
      </p>

      <p id="login-error" role="alert" className={error && !checking ? "font-semibold text-danger" : "sr-only"}>
        {checking ? "" : (error ?? "")}
      </p>

      {hydrated ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-touch w-full rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:bg-fg-muted"
        >
          {pending ? "확인하는 중" : "들어가기"}
        </button>
      ) : (
        <div className="flex min-h-touch w-full items-center justify-center rounded bg-accent px-4 font-semibold">들어가기</div>
      )}
    </>
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="relative">
        {checking && (
          <div className="absolute inset-x-0 top-0 flex flex-col gap-4">
            {error === null && (
              <p role="status" className="flex items-center gap-2 text-fg-muted">
                <LoaderCircle aria-hidden className="size-5 animate-spin motion-reduce:animate-none" />
                이 기기에 저장된 로그인을 확인하는 중입니다.
              </p>
            )}
            <p role="alert" className={error ? "font-semibold text-danger" : "sr-only"}>
              {error ?? ""}
            </p>
            <ReloadPendingNotice />
          </div>
        )}
        {hydrated ? (
          <form method="post" onSubmit={submit} noValidate className={checking ? "invisible flex flex-col gap-5" : "flex flex-col gap-5"}>
            {fields}
          </form>
        ) : (
          <div className="invisible flex flex-col gap-5">{fields}</div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <SwitchButton onClick={switchStudent} disabled={pending || !hydrated || reloading} />
        <Link href="/admin/login" className={checking ? "invisible inline-flex min-h-touch items-center px-2 text-head font-normal text-fg-muted underline" : "inline-flex min-h-touch items-center px-2 text-head font-normal text-fg-muted underline"}>
          교사 로그인
        </Link>
      </div>
    </div>
  );
}

function SwitchButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="min-h-touch rounded px-2 text-head font-normal text-accent underline disabled:text-fg-muted">
      다른 학생으로 로그인
    </button>
  );
}
