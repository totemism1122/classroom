"use client";

import { useState } from "react";
import { MIN_PASSWORD_LENGTH } from "@/components/auth/teacher-login-form";
import { postJson } from "@/lib/api-client";
import { passwordChangeFailureMessage } from "@/lib/auth-messages";
import { useHydrated } from "@/lib/use-hydrated";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN_PRIMARY, CARD, INPUT, LABEL } from "./ui";

/** 교사 스스로 비밀번호 바꾸기(ADR 0033). 값은 폼에만 있고 저장하지 않는다. 최종 판정은 서버가 한다. */
export function PasswordChangePanel({ email }: { email: string }) {
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const currentPassword = String(data.get("currentPassword") ?? "");
    const newPassword = String(data.get("newPassword") ?? "");
    const fail = (text: string) => setMessage({ kind: "error", text });
    if (currentPassword === "") return fail("지금 비밀번호를 입력해 주세요.");
    if ([...newPassword].length < MIN_PASSWORD_LENGTH) return fail(`새 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
    if (newPassword === currentPassword) return fail("새 비밀번호는 지금 비밀번호와 달라야 합니다.");
    if (newPassword !== String(data.get("confirmPassword") ?? "")) return fail("새 비밀번호 확인이 일치하지 않습니다.");
    setMessage(null);
    setBusy(true);
    const result = await postJson("/api/admin/me/password", { currentPassword, newPassword });
    if (result.ok) {
      form.reset();
      setMessage({ kind: "ok", text: "비밀번호를 바꿨습니다. 다른 기기는 모두 로그아웃되었습니다." });
    } else fail(passwordChangeFailureMessage(result));
    setBusy(false);
  };

  return (
    <>
      <h1 className="text-2xl font-semibold">내 계정</h1>
      <p className="mt-1 text-fg-muted">{email}</p>

      <section aria-labelledby="password-heading" className={`${CARD} mt-6 max-w-md`}>
        <h2 id="password-heading" className="text-xl font-semibold">
          비밀번호 바꾸기
        </h2>
        <p id="password-policy" className={`${LABEL} mt-1`}>
          {MIN_PASSWORD_LENGTH}자 이상이어야 합니다. 바꾸면 다른 곳의 로그인은 모두 끊기고, 「이 기기 기억」은 이 기기까지 모두 풀립니다.
        </p>
        <form method="post" onSubmit={submit} noValidate className="mt-4 flex flex-col gap-4">
          {/* 비밀번호 관리자가 어느 계정의 비밀번호인지 알게 한다. */}
          <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
          <fieldset disabled={!hydrated} className="contents">
            {[
              ["currentPassword", "지금 비밀번호", "current-password"],
              ["newPassword", "새 비밀번호", "new-password"],
              ["confirmPassword", "새 비밀번호 확인", "new-password"],
            ].map(([name, label, autoComplete]) => (
              <label key={name} className="flex flex-col gap-1">
                <span className={LABEL}>{label}</span>
                <input type="password" name={name} readOnly={busy} autoComplete={autoComplete} aria-describedby={name === "newPassword" ? "password-policy" : undefined} className={INPUT} />
              </label>
            ))}
            <button type="submit" disabled={busy} className={BTN_PRIMARY}>
              {busy ? "확인하는 중" : "비밀번호 바꾸기"}
            </button>
          </fieldset>
        </form>
      </section>

      <PanelMessage message={message} />
    </>
  );
}
