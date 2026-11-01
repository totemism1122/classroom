"use client";

import { LockOpen, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getJson, postEmpty } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { ConfirmDialog } from "./confirm-dialog";
import { BTN, BTN_PRIMARY, CARD } from "./ui";

// 학생 로그인 IP 잠금 확인·해제 (ADR 0016, ADR 0012 이월). 교사가 지금 접속한 네트워크(IP) 하나만 다룬다.
// 학교 와이파이는 IP 하나를 함께 쓰므로, 학생 한 명이 일부러 잠가도 처음 로그인하는 기기는 15분간 막힌다. 풀면 같은 IP의 모든 학생에게 적용된다.
// 기기 잠금(한 브라우저만 15분)과 "최근 잠금 목록"은 다루지 않는다.

type State = { ip: { locked: boolean; retryAfterSeconds: number | null } } | "unknown-ip" | "error" | null;

export function LoginLockCard({ courseId }: { courseId: string }) {
  const base = `/api/admin/courses/${courseId}/login-lock`;
  const [state, setState] = useState<State>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const hydrated = useHydrated(); // 서버 렌더된 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)

  const refresh = useCallback(async () => {
    const result = await getJson<{ ip: { locked: boolean; retryAfterSeconds: number | null } }>(base);
    if (result.ok) setState(result.data);
    else setState(result.code === "ip_unknown" ? "unknown-ip" : "error");
  }, [base]);

  useEffect(() => {
    // 마운트할 때 한 번 상태를 가져온다(외부 시스템 동기화).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const release = async () => {
    setPending(true);
    const result = await postEmpty<{ released: boolean }>(`${base}/release`);
    setPending(false);
    setConfirming(false);
    if (!result.ok) {
      // 429: 교사별 해제 상한(1시간 3번)에 걸렸다
      const wait = result.status === 429 && result.retryAfter ? ` 약 ${Math.ceil(result.retryAfter / 60)}분 뒤에 다시 시도할 수 있습니다.` : "";
      setMessage((result.message ?? "잠금을 풀지 못했습니다. 다시 시도해 주세요.") + wait);
      return;
    }
    setMessage(result.data.released ? "잠금을 풀었습니다. 학생들이 다시 로그인할 수 있습니다." : "이미 풀려 있습니다.");
    await refresh();
  };

  const locked = typeof state === "object" && state !== null && state.ip.locked;
  const minutes = typeof state === "object" && state !== null && state.ip.retryAfterSeconds ? Math.ceil(state.ip.retryAfterSeconds / 60) : 0;

  return (
    <section aria-labelledby="lock-heading" className={CARD}>
      <h2 id="lock-heading" className="text-xl font-semibold">
        학생 로그인 잠금
      </h2>
      <p className="mt-1 text-fg-muted">
        잘못된 코드가 짧은 시간에 아주 많이 들어오면 그 네트워크(IP)에서 처음 로그인하는 기기가 15분간 막힙니다. 여기서는 선생님이 지금 접속한 네트워크만 확인하고 풀 수 있습니다. 학생이 다른 네트워크(예: 학생 와이파이)를 쓰면 여기서 풀 수 없고, 15분 뒤에 저절로 풀립니다. 풀기는 한 시간에 3번까지입니다.
      </p>
      <p data-testid="lock-status" role="status" className="mt-3 font-semibold">
        {state === null && "확인하는 중입니다."}
        {state === "error" && "잠금 상태를 확인하지 못했습니다."}
        {state === "unknown-ip" && "접속 주소를 확인할 수 없어 잠금을 확인할 수 없습니다."}
        {typeof state === "object" && state !== null && (locked ? `선생님이 지금 접속한 네트워크는 잠겨 있습니다 (약 ${minutes}분 남음)` : "선생님이 지금 접속한 네트워크는 잠겨 있지 않습니다.")}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={() => void refresh()} disabled={!hydrated} className={BTN}>
          <RefreshCw aria-hidden className="size-5" />
          다시 확인
        </button>
        <button type="button" onClick={() => setConfirming(true)} disabled={!locked} className={BTN_PRIMARY}>
          <LockOpen aria-hidden className="size-5" />
          잠금 풀기
        </button>
      </div>
      <p role="status" data-testid="lock-message" className={message ? "mt-3" : "sr-only"}>
        {message}
      </p>
      <ConfirmDialog open={confirming} title="이 네트워크의 로그인 잠금을 풀까요?" confirmLabel="잠금 풀기" pending={pending} onConfirm={release} onCancel={() => setConfirming(false)}>
        <p>이 네트워크를 쓰는 모든 강좌의 학생이 다시 로그인할 수 있게 됩니다. 풀린 기록은 감사 기록에 남습니다.</p>
        <p className="text-fg-muted">누군가 일부러 잠근 것이라면 다시 잠길 수 있습니다.</p>
      </ConfirmDialog>
    </section>
  );
}
