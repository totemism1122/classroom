"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { QrCode } from "@/components/auth/qr-code";
import { postJson, type ApiFailure } from "@/lib/api-client";
import { setupFailureMessage, teacherPasswordFailureMessage, totpFailureMessage } from "@/lib/auth-messages";
import { TOTP_LENGTH, formatTotpInput } from "@/lib/code-input";
import { groupSecret, secretFromOtpauthUri } from "@/lib/otpauth";

// 교사 로그인 (이슈 #8, ADR 0014): 이메일·비밀번호 → TOTP 6자리. 초대받은 교사의 첫 로그인(next: "setup")이면
// 새 비밀번호 + 인증 앱 등록(QR·수동 입력 키) + 6자리 확인 화면으로 간다.
// otpauth URI(TOTP 비밀 포함)는 이 컴포넌트의 상태에만 둔다: 저장소·URL·외부 서비스로 내보내지 않는다.
const MIN_PASSWORD_LENGTH = 12; // 서버 정책(password.ts)과 같다. 최종 판정은 서버가 한다.
const HINT = "text-head font-normal text-fg-muted";
const INPUT = "min-h-touch w-full rounded border border-line-strong bg-bg px-3";
const PRIMARY = "min-h-touch w-full rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover disabled:bg-fg-muted";

type Step = "password" | "totp" | "setup";

const subscribeNothing = () => () => {};
/** 서버 렌더와 하이드레이션 직전에는 false, 하이드레이션이 끝난 뒤에는 true. */
const useHydrated = () => useSyncExternalStore(subscribeNothing, () => true, () => false);

export function TeacherLoginForm() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("password");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [otpauthUri, setOtpauthUri] = useState<string | null>(null);
  // "이 기기 기억"(ADR 0017): 기본 해제. 켠 로그인에서만 서버가 이 기기에 신뢰 표시를 준다.
  const [trustDevice, setTrustDevice] = useState(false);
  const hydrated = useHydrated();
  const formRef = useRef<HTMLFormElement>(null);
  const tempPassword = useRef(""); // 첫 로그인: "임시 비밀번호와 달라야 한다"를 화면에서 먼저 확인하려고 이 컴포넌트 안에서만 쓴다

  // 오류가 나면 초점을 그 단계의 입력란으로 옮긴다(스크린리더는 role=alert 문구를 바로 읽는다).
  useEffect(() => {
    if (error) formRef.current?.querySelector<HTMLInputElement>("[data-focus-on-error]")?.focus();
  }, [error]);

  const toPassword = (message: string) => {
    tempPassword.current = "";
    setOtpauthUri(null);
    setStep("password");
    setError(message);
  };

  // 세션(10분)이 끝났거나 사라졌다면 처음부터 다시 해야 한다.
  const sessionLost = (f: ApiFailure) => (f.status === 401 && f.code !== "invalid_totp") || f.status === 403;

  const startSetup = async (): Promise<string | null> => {
    const started = await postJson<{ otpauthUri: string }>("/api/auth/teacher/setup/start");
    if (!started.ok) return setupFailureMessage(started);
    setOtpauthUri(started.data.otpauthUri);
    return null;
  };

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
    const result = await postJson<{ next: "totp" | "setup" }>("/api/auth/teacher", { email, password });
    if (!result.ok) {
      setError(teacherPasswordFailureMessage(result));
      setPending(false);
      return;
    }
    if (result.data.next === "setup") {
      tempPassword.current = password;
      const failure = await startSetup();
      setPending(false);
      if (failure) {
        tempPassword.current = "";
        setError(failure);
        return;
      }
    } else {
      setPending(false);
    }
    setStep(result.data.next);
  };

  const submitTotp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const code = formatTotpInput(String(new FormData(event.currentTarget).get("code") ?? ""));
    if (code.length !== TOTP_LENGTH) {
      setError(`인증 앱의 ${TOTP_LENGTH}자리 숫자를 입력해 주세요.`);
      return;
    }
    setError(null);
    setPending(true);
    const result = await postJson("/api/auth/teacher/totp", { code, trustDevice });
    if (!result.ok) {
      if (sessionLost(result)) toPassword(totpFailureMessage(result));
      else setError(totpFailureMessage(result));
      setPending(false);
      return;
    }
    router.replace("/admin");
  };

  const submitSetup = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get("newPassword") ?? "");
    const confirm = String(form.get("confirmPassword") ?? "");
    const code = formatTotpInput(String(form.get("code") ?? ""));
    if ([...newPassword].length < MIN_PASSWORD_LENGTH) return setError(`새 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
    if (newPassword === tempPassword.current) return setError("새 비밀번호는 임시 비밀번호와 달라야 합니다.");
    if (newPassword !== confirm) return setError("새 비밀번호 확인이 일치하지 않습니다.");
    if (code.length !== TOTP_LENGTH) return setError(`인증 앱의 ${TOTP_LENGTH}자리 숫자를 입력해 주세요.`);
    setError(null);
    setPending(true);
    const result = await postJson("/api/auth/teacher/setup/finish", { newPassword, code, trustDevice });
    if (!result.ok) {
      if (result.status === 409) {
        // 등록 정보가 바뀌었다(다른 탭에서 설정을 다시 시작했다 등). 새 QR을 받아 다시 등록하게 한다.
        const failure = await startSetup();
        setError(failure ?? setupFailureMessage(result));
      } else if (sessionLost(result)) {
        toPassword(setupFailureMessage(result));
      } else {
        setError(setupFailureMessage(result));
      }
      setPending(false);
      return;
    }
    tempPassword.current = "";
    router.replace("/admin");
  };

  const errorLine = (
    <p id="login-error" role="alert" className={error ? "font-semibold text-danger" : "sr-only"}>
      {error ?? ""}
    </p>
  );

  if (step === "password") {
    return (
      <form ref={formRef} method="post" onSubmit={submitPassword} noValidate className="flex flex-col gap-5">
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
        {errorLine}
        <button type="submit" disabled={pending || !hydrated} className={PRIMARY}>
          {pending ? "확인하는 중" : "다음"}
        </button>
        <FooterLink />
      </form>
    );
  }

  if (step === "totp") {
    return (
      <form ref={formRef} method="post" onSubmit={submitTotp} noValidate className="flex flex-col gap-5">
        <TrustDeviceField id="trust-device" checked={trustDevice} onChange={setTrustDevice} />
        <div className="flex flex-col gap-2">
          <label htmlFor="totp" className="font-semibold">
            인증 코드 ({TOTP_LENGTH}자리)
          </label>
          <TotpInput id="totp" describedBy="totp-help login-error" invalid={error !== null} autoFocus focusOnError />
          <p id="totp-help" className={HINT}>
            인증 앱에 표시된 {TOTP_LENGTH}자리 숫자를 입력하세요.
          </p>
        </div>
        {errorLine}
        <button type="submit" disabled={pending || !hydrated} className={PRIMARY}>
          {pending ? "확인하는 중" : "로그인"}
        </button>
        <FooterLink />
      </form>
    );
  }

  const secret = otpauthUri ? secretFromOtpauthUri(otpauthUri) : null;
  return (
    <form ref={formRef} method="post" onSubmit={submitSetup} noValidate className="flex flex-col gap-6" aria-label="첫 로그인 설정">
      <p className="text-fg-muted">처음 로그인하셨습니다. 새 비밀번호를 정하고 인증 앱을 등록하면 로그인이 끝납니다.</p>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 font-semibold">1. 새 비밀번호</legend>
        <p id="password-policy" className={HINT}>
          {MIN_PASSWORD_LENGTH}자 이상이어야 하고, 받은 임시 비밀번호와 달라야 합니다.
        </p>
        <div className="flex flex-col gap-2">
          <label htmlFor="newPassword">새 비밀번호</label>
          <input id="newPassword" name="newPassword" type="password" autoComplete="new-password" aria-describedby="password-policy" autoFocus aria-invalid={error !== null} data-focus-on-error className={INPUT} />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor="confirmPassword">새 비밀번호 확인</label>
          <input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" aria-invalid={error !== null} className={INPUT} />
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 font-semibold">2. 인증 앱 등록</legend>
        <p className={HINT}>인증 앱(Google Authenticator 등)에서 QR 코드를 스캔하세요. 스캔이 안 되면 아래 키를 직접 입력합니다.</p>
        {otpauthUri && (
          <div className="flex flex-col items-start gap-3">
            <QrCode value={otpauthUri} label="인증 앱 등록용 QR 코드" />
            {secret && (
              <div>
                <p className={HINT}>수동 입력 키</p>
                <code data-testid="manual-key" className="block break-all font-mono text-body font-semibold">
                  {groupSecret(secret)}
                </code>
              </div>
            )}
          </div>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 font-semibold">3. 인증 코드 확인</legend>
        <TrustDeviceField id="setup-trust-device" checked={trustDevice} onChange={setTrustDevice} />
        <div className="flex flex-col gap-2">
          <label htmlFor="setup-totp">인증 앱에 표시된 {TOTP_LENGTH}자리 숫자</label>
          <TotpInput id="setup-totp" describedBy="login-error" invalid={error !== null} />
        </div>
      </fieldset>

      {errorLine}
      <button type="submit" disabled={pending || !hydrated || !otpauthUri} className={PRIMARY}>
        {pending ? "확인하는 중" : "설정 완료"}
      </button>
    </form>
  );
}

// 학생 로그인의 "이 기기 기억"과 같은 모양: 코드 입력란 위에서 먼저 고르게 한다.
function TrustDeviceField({ id, checked, onChange }: { id: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="flex min-h-touch items-center gap-3">
        <input id={id} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} aria-describedby={`${id}-help`} className="size-6 shrink-0 accent-accent" />
        이 기기 기억
      </label>
      <p id={`${id}-help`} className={HINT}>
        개인 기기에서만 선택하세요. 학교 공용 PC에서는 선택하지 마세요. 코드를 입력하기 전에 골라 주세요.
      </p>
    </div>
  );
}

function TotpInput({ id, describedBy, invalid, autoFocus = false, focusOnError = false }: { id: string; describedBy: string; invalid: boolean; autoFocus?: boolean; focusOnError?: boolean }) {
  // 제어 입력으로 두지 않고 제출 때 FormData에서 읽는다. 붙여넣은 "123 456"도 formatTotpInput이 정리한다.
  return (
    <input
      id={id}
      name="code"
      type="text"
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={TOTP_LENGTH + 4}
      aria-describedby={describedBy}
      autoFocus={autoFocus}
      aria-invalid={invalid}
      data-focus-on-error={focusOnError ? "" : undefined}
      className={`${INPUT} text-center font-mono text-2xl tracking-widest`}
    />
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
