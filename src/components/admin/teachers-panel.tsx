"use client";

import { Copy, KeyRound, Power, UserPlus } from "lucide-react";
import { useCallback, useState } from "react";
import { getJson, postEmpty, postJson } from "@/lib/api-client";
import { formatSeoulDateTime } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useClearOnRestore, useLeaveGuard } from "@/lib/use-leave-guard";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 교사 계정 관리(owner 전용, ADR 0014·0016). 서버가 requireOwnerPage()로 막은 화면이고, 쓰기 API도 requireOwner()다.
// 임시 비밀번호(평문)는 초대·재발급 응답을 받아 이 컴포넌트의 상태에만 둔다: 한 번 보여 주고 복사하게 하며, 저장소·URL·서버에 남기지 않는다.

export type TeacherRow = {
  id: string;
  email: string;
  role: "owner" | "teacher";
  mustChangePassword: boolean;
  tempPasswordExpiresAt: string | null;
  totpEnabledAt: string | null;
  disabledAt: string | null;
};

type Props = { initialTeachers: TeacherRow[]; selfId: string };
type Issued = { email: string; tempPassword: string; expiresAt: string; reason: "invite" | "reset" };
type Pending = { kind: "reset" | "disable"; teacher: TeacherRow } | null;

const LEAVE_MESSAGE = "임시 비밀번호는 지금 한 번만 보입니다. 아직 전달하지 않았다면 이 화면에 머물러 주세요. 떠날까요?";

function statusOf(t: TeacherRow): string {
  if (t.disabledAt) return "비활성";
  if (t.mustChangePassword) return `첫 로그인 대기 (임시 비밀번호 ${formatSeoulDateTime(t.tempPasswordExpiresAt)}까지)`;
  return "사용 중";
}

export function TeachersPanel({ initialTeachers, selfId }: Props) {
  const [teachers, setTeachers] = useState(initialTeachers);
  const [email, setEmail] = useState("");
  const [issued, setIssued] = useState<Issued | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated(); // 초대 폼은 하이드레이션이 끝나야 입력·제출할 수 있다(이슈 #24)
  const [message, setMessage] = useState<PanelMessageValue>(null);
  useLeaveGuard(issued ? LEAVE_MESSAGE : null);
  // 뒤로 가기 캐시에서 되살아나면 메모리의 임시 비밀번호도 비운다
  useClearOnRestore(useCallback(() => setIssued(null), []));

  const fail = (text: string) => setMessage({ kind: "error", text });
  const ok = (text: string) => setMessage({ kind: "ok", text });

  const reload = async () => {
    const result = await getJson<{ teachers: TeacherRow[] }>("/api/admin/teachers");
    if (result.ok) setTeachers(result.data.teachers);
    else fail("목록을 다시 불러오지 못했습니다. 화면을 새로고침하면 임시 비밀번호가 사라지니, 먼저 전달해 주세요.");
  };

  const invite = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    const result = await postJson<{ teacher: TeacherRow; tempPassword: string; expiresAt: string }>("/api/admin/teachers", { email });
    if (result.ok) {
      setIssued({ email: result.data.teacher.email, tempPassword: result.data.tempPassword, expiresAt: result.data.expiresAt, reason: "invite" });
      setEmail("");
      await reload();
    } else fail(result.message ?? "초대하지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const confirmPending = async () => {
    if (!pending) return;
    const { kind, teacher } = pending;
    setBusy(true);
    setMessage(null);
    if (kind === "reset") {
      const result = await postEmpty<{ tempPassword: string; expiresAt: string }>(`/api/admin/teachers/${teacher.id}/reset`);
      if (result.ok) setIssued({ email: teacher.email, tempPassword: result.data.tempPassword, expiresAt: result.data.expiresAt, reason: "reset" });
      else fail(result.message ?? "재발급하지 못했습니다. 다시 시도해 주세요.");
    } else {
      const result = await postEmpty(`/api/admin/teachers/${teacher.id}/disable`);
      if (result.ok) ok(`${teacher.email} 계정을 비활성화했습니다. 로그인된 기기는 모두 로그아웃됩니다.`);
      else fail(result.message ?? "비활성화하지 못했습니다. 다시 시도해 주세요.");
    }
    await reload();
    setBusy(false);
    setPending(null);
  };

  const copy = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.tempPassword);
      ok("임시 비밀번호를 복사했습니다.");
    } catch {
      fail("복사하지 못했습니다. 비밀번호를 직접 선택해 복사해 주세요.");
    }
  };

  return (
    <>
      <h1 className="text-2xl font-semibold">교사 계정</h1>
      <p className="mt-1 text-fg-muted">동료 교사를 초대하고 임시 비밀번호를 다시 발급하거나 계정을 비활성화합니다. 관리 교사(owner)만 볼 수 있습니다.</p>

      <PanelMessage message={message} />

      {issued && (
        <section aria-labelledby="temp-heading" className="mt-6 rounded border border-warning bg-bg-subtle p-4">
          <h2 id="temp-heading" className="text-xl font-semibold">
            {issued.reason === "invite" ? "초대했습니다" : "임시 비밀번호를 다시 발급했습니다"}
          </h2>
          <p className="mt-1">
            <span className="font-semibold">{issued.email}</span>의 임시 비밀번호입니다. 지금 한 번만 보이니 안전한 방법으로 전달하세요. {formatSeoulDateTime(issued.expiresAt)}까지 첫 로그인을 해야 합니다.
          </p>
          <p className="mt-3 flex flex-wrap items-center gap-3">
            <output data-testid="temp-password" className="select-all rounded border border-line-strong bg-bg px-3 py-2 font-mono text-lg tracking-wider">
              {issued.tempPassword}
            </output>
            <button type="button" onClick={copy} className={BTN}>
              <Copy aria-hidden className="size-5" />
              복사
            </button>
            <button type="button" onClick={() => setIssued(null)} className={BTN}>
              닫기
            </button>
          </p>
          <p className="mt-2 text-head font-normal text-fg-muted">이 화면을 새로고침하거나 떠나면 다시 볼 수 없습니다. 잃어버리면 임시 비밀번호를 다시 발급하세요.</p>
        </section>
      )}

      <section aria-labelledby="invite-heading" className={`${CARD} mt-6`}>
        <h2 id="invite-heading" className="text-xl font-semibold">
          동료 교사 초대
        </h2>
        <form onSubmit={invite} className="mt-3 flex flex-wrap items-end gap-3">
          <fieldset disabled={!hydrated} className="contents">
            <label className="flex flex-col gap-1">
              <span className={LABEL}>이메일</span>
              <input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} className={`${INPUT} w-72`} />
            </label>
            <button type="submit" disabled={busy} className={BTN_PRIMARY}>
              <UserPlus aria-hidden className="size-5" />
              초대
            </button>
          </fieldset>
        </form>
      </section>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">교사 목록</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>이메일</th>
              <th scope="col" className={TH}>역할</th>
              <th scope="col" className={TH}>상태</th>
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {teachers.map((teacher) => (
              <tr key={teacher.id} data-testid="teacher-row">
                <td className={TD}>{teacher.email}</td>
                <td className={TD}>{teacher.role === "owner" ? "관리 교사" : "교사"}</td>
                <td className={TD}>{statusOf(teacher)}</td>
                <td className={TD}>
                  {teacher.id === selfId ? (
                    <span className="text-fg-muted">내 계정</span>
                  ) : teacher.disabledAt ? (
                    <span className="text-fg-muted">-</span>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      <button type="button" disabled={busy || !hydrated} onClick={() => setPending({ kind: "reset", teacher })} className={BTN} aria-label={`${teacher.email} 임시 비밀번호 재발급`}>
                        <KeyRound aria-hidden className="size-5" />
                        임시 비밀번호 재발급
                      </button>
                      <button type="button" disabled={busy || !hydrated} onClick={() => setPending({ kind: "disable", teacher })} className={BTN} aria-label={`${teacher.email} 비활성화`}>
                        <Power aria-hidden className="size-5" />
                        비활성화
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={pending?.kind === "reset"}
        title="임시 비밀번호를 다시 발급할까요?"
        confirmLabel="재발급"
        danger
        pending={busy}
        onConfirm={confirmPending}
        onCancel={() => setPending(null)}
      >
        <p>{pending?.teacher.email}의 비밀번호와 인증 앱 등록이 지워지고, 로그인된 기기는 모두 로그아웃됩니다. 새 임시 비밀번호로 첫 로그인을 다시 해야 합니다.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={pending?.kind === "disable"}
        title="교사 계정을 비활성화할까요?"
        confirmLabel="비활성화"
        danger
        pending={busy}
        onConfirm={confirmPending}
        onCancel={() => setPending(null)}
      >
        <p>{pending?.teacher.email}은(는) 더 이상 로그인할 수 없고, 로그인된 기기는 모두 로그아웃됩니다. 이 교사의 강좌와 학생 데이터는 지워지지 않습니다.</p>
      </ConfirmDialog>
    </>
  );
}
