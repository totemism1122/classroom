"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ReloadPendingNotice } from "@/components/auth/reload-pending-notice";
import { postJson } from "@/lib/api-client";
import { passwordChangeFailureMessage, teacherPasswordFailureMessage } from "@/lib/auth-messages";
import { reloadIfSignedInScreenCached, useReloadPending } from "@/lib/screen-cache";
import { useHydrated } from "@/lib/use-hydrated";

// 교사 로그인 (이슈 #8, ADR 0014, 0021): 이메일·비밀번호가 맞으면 곧바로 로그인된다(2차 인증 없음).
// 초대·재발급으로 임시 비밀번호를 받은 교사(next: "password")는 같은 폼 안에서 새 비밀번호를 정하는 단계로 넘어가고,
// 그 전에는 교사 화면·API를 쓸 수 없다(서버가 막는다).
// 학생 로그인처럼 앞사람의 화면이 캐시에 남지 않게 한다(이슈 294): 열릴 때 필요하면 문서를 새로 읽고, 들어갈 때는 언제나 새로 읽는다.
export const MIN_PASSWORD_LENGTH = 12; // 서버 정책(password.ts)과 같다. 최종 판정은 서버가 한다.
const HINT = "text-head font-normal text-fg-muted";
const INPUT = "min-h-touch w-full rounded border border-line-strong bg-bg px-3";
const PRIMARY = "min-h-touch w-full rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:bg-fg-muted";

type Step = "password" | "change";

/** 관리자 홈으로 들어간다. router 이동은 앞사람의 화면 캐시를 남기므로 문서를 바꾼다. */
const enter = () => window.location.replace("/admin");

export function TeacherLoginForm() {
  const [step, setStep] = useState<Step>("password");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // "이 기기 기억"(ADR 0017): 기본 해제. 켠 로그인에서만 서버가 이 기기에 신뢰 표시를 준다.
  const [trustDevice, setTrustDevice] = useState(false);
  const hydrated = useHydrated();
  const reloading = useReloadPending(); // 새로 읽히면 사라질 입력을 받지 않는다
  const formRef = useRef<HTMLFormElement>(null);
  const tempPassword = useRef(""); // 임시 비밀번호로 들어온 교사: "임시 비밀번호와 달라야 한다"를 화면에서 먼저 확인하려고 이 컴포넌트 안에서만 쓴다

  useEffect(() => {
    reloadIfSignedInScreenCached();
  }, []);

  // 오류가 나면 초점을 그 단계의 입력란으로 옮긴다(스크린리더는 role=alert 문구를 바로 읽는다).
  useEffect(() => {
    if (error) formRef.current?.querySelector<HTMLInputElement>("[data-focus-on-error]")?.focus();
  }, [error]);

  const submitPassword = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    if (email === "" || password === "") {
      setError("이메일과 비밀번호를 입력해 주세요.");
      return;
    }
    setError(null);
    setPending(true);
    const result = await postJson<{ next: "admin" | "password" }>("/api/auth/teacher", { email, password, trustDevice });
    if (!result.ok) {
      setError(teacherPasswordFailureMessage(result));
      setPending(false);
      return;
    }
    if (result.data.next === "password") {
      tempPassword.current = password;
      setPending(false);
      setStep("change");
      return;
    }
    enter();
  };

  const submitChange = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get("newPassword") ?? "");
    const confirm = String(form.get("confirmPassword") ?? "");
    if ([...newPassword].length < MIN_PASSWORD_LENGTH) return setError(`새 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
    if (newPassword === tempPassword.current) return setError("새 비밀번호는 임시 비밀번호와 달라야 합니다.");
    if (newPassword !== confirm) return setError("새 비밀번호 확인이 일치하지 않습니다.");
    setError(null);
    setPending(true);
    const result = await postJson("/api/auth/teacher/password", { newPassword, trustDevice });
    if (!result.ok) {
      // 세션이 끝났거나 계정 정보가 바뀌었다면(401·403·409) 처음부터 다시 로그인해야 한다.
      if (result.status === 401 || result.status === 403 || result.status === 409) {
        tempPassword.current = "";
        setStep("password");
      }
      setError(passwordChangeFailureMessage(result));
      setPending(false);
      return;
    }
    tempPassword.current = "";
    enter();
  };

  const errorLine = (
    <p id="login-error" role="alert" className={error ? "font-semibold text-danger" : "sr-only"}>
      {error ?? ""}
    </p>
  );

  if (step === "password") {
    return (
      <form ref={formRef} method="post" onSubmit={submitPassword} noValidate className="flex flex-col gap-5">
        <ReloadPendingNotice />
        <fieldset disabled={reloading} className="contents">
          <div className="flex flex-col gap-2">
            <label htmlFor="email" className="font-semibold">
              이메일
            </label>
            <input id="email" name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus aria-invalid={error !== null} className={INPUT} />
          </div>
          <div className="flex flex-col gap-2">
            <label htmlFor="password" className="font-semibold">
              비밀번호
            </label>
            <input id="password" name="password" type="password" autoComplete="current-password" aria-describedby="login-error" aria-invalid={error !== null} data-focus-on-error className={INPUT} />
            <p className={HINT}>처음 로그인하는 교사는 받은 임시 비밀번호를 입력하세요.</p>
          </div>
          <TrustDeviceField id="trust-device" checked={trustDevice} onChange={setTrustDevice} />
          {errorLine}
          <button type="submit" disabled={pending || !hydrated} className={PRIMARY}>
            {pending ? "확인하는 중" : "로그인"}
          </button>
          <FooterLink />
        </fieldset>
      </form>
    );
  }

  return (
    <form ref={formRef} method="post" onSubmit={submitChange} noValidate className="flex flex-col gap-6" aria-label="새 비밀번호 설정">
      <p className="text-fg-muted">처음 로그인하셨습니다. 새 비밀번호를 정하면 로그인이 끝납니다.</p>
      <div className="flex flex-col gap-3">
        <p id="password-policy" className={HINT}>
          {MIN_PASSWORD_LENGTH}자 이상이어야 하고, 받은 임시 비밀번호와 달라야 합니다.
        </p>
        <div className="flex flex-col gap-2">
          <label htmlFor="newPassword" className="font-semibold">
            새 비밀번호
          </label>
          <input id="newPassword" name="newPassword" type="password" autoComplete="new-password" aria-describedby="password-policy login-error" autoFocus aria-invalid={error !== null} data-focus-on-error className={INPUT} />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor="confirmPassword" className="font-semibold">
            새 비밀번호 확인
          </label>
          <input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" aria-invalid={error !== null} className={INPUT} />
        </div>
      </div>
      <TrustDeviceField id="change-trust-device" checked={trustDevice} onChange={setTrustDevice} />
      {errorLine}
      <button type="submit" disabled={pending || !hydrated} className={PRIMARY}>
        {pending ? "확인하는 중" : "비밀번호 변경"}
      </button>
    </form>
  );
}

// 학생 로그인의 "이 기기 기억"과 같은 모양이다. 비밀번호 입력을 생략하는 기능이 아니라, 이 기기의 시도 횟수를 따로 세는 것이다(ADR 0017).
function TrustDeviceField({ id, checked, onChange }: { id: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="flex min-h-touch items-center gap-3">
        <input id={id} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} aria-describedby={`${id}-help`} className="size-6 shrink-0 accent-accent" />
        이 기기 기억
      </label>
      <p id={`${id}-help`} className={HINT}>
        이 기기의 로그인 시도 횟수를 따로 세어, 다른 사람이 내 이메일로 틀린 시도를 해도 이 기기는 잠기지 않습니다. 비밀번호는 매번 입력해야 합니다. 개인 기기에서만 선택하세요. 학교 공용 PC에서는 선택하지 마세요.
      </p>
    </div>
  );
}

function FooterLink() {
  return (
    <div className="border-t border-line pt-3">
      <Link href="/login" className="inline-flex min-h-touch items-center px-2 text-head font-normal text-fg-muted underline">
        학생 로그인
      </Link>
    </div>
  );
}
