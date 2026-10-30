"use client";

import { useEffect, useId, useRef } from "react";
import { BTN, BTN_DANGER, BTN_PRIMARY } from "./ui";

// 확인 대화상자: 브라우저 기본 <dialog>를 모달로 연다(초점 가두기·Esc 닫기·배경 비활성은 브라우저가 처리한다).
// 되돌릴 수 없는 작업(재발급, 비활성화, 잠금 해제, 읽기 전용 전환)은 이 대화상자를 거친다.
// 닫히면 브라우저가 대화상자를 연 버튼으로 초점을 돌려주는데, 그 버튼이 사라졌거나 비활성이 되었으면(예: 비활성화한 학생의 버튼이 "활성화"로 바뀜)
// 초점이 문서 처음으로 날아가므로 작업 결과 문구(PanelMessage, id="panel-message")로 옮긴다.

type Props = {
  open: boolean;
  title: string;
  confirmLabel: string;
  /** 위험한 작업이면 확인 버튼을 오류색으로 */
  danger?: boolean;
  pending?: boolean;
  /** 확인 버튼만 막는다(예: 선택값이 아직 없을 때) */
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: React.ReactNode;
};

const lostFocus = () => {
  const active = document.activeElement;
  return !active || active === document.body || (active instanceof HTMLButtonElement && active.disabled) || !active.isConnected;
};

export function ConfirmDialog({ open, title, confirmLabel, danger, pending, confirmDisabled, onConfirm, onCancel, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const wasOpen = useRef(false);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    if (!open && wasOpen.current) {
      // 닫힌 직후 브라우저의 초점 복귀와 부모의 화면 갱신이 끝난 다음에 확인한다.
      const frame = requestAnimationFrame(() => {
        if (lostFocus()) document.getElementById("panel-message")?.focus();
      });
      wasOpen.current = false;
      return () => cancelAnimationFrame(frame);
    }
    wasOpen.current = open;
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault(); // Esc: 상태는 부모가 정한다
        if (!pending) onCancel();
      }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded border border-line bg-bg p-6 text-fg shadow-lg backdrop:bg-fg/40"
    >
      {open && (
        <>
          <h2 id={titleId} className="text-xl font-semibold">
            {title}
          </h2>
          <div className="mt-3 flex flex-col gap-2">{children}</div>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <button type="button" onClick={onCancel} disabled={pending} className={BTN}>
              취소
            </button>
            <button type="button" onClick={onConfirm} disabled={pending || confirmDisabled} className={danger ? BTN_DANGER : BTN_PRIMARY}>
              {confirmLabel}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
