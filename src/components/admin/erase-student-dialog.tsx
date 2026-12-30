"use client";

import { useState } from "react";
import { postJson } from "@/lib/api-client";
import { studentLabel } from "@/lib/format";
import type { ErasurePreview, ErasureResult } from "@/modules/courses/erasure";
import { ConfirmDialog } from "./confirm-dialog";
import { INPUT, LABEL } from "./ui";

// 학생 개인 삭제(ADR 0028 2절): 표별 건수를 보이고 "번호 이름"을 그대로 입력해야 지운다. 미리보기(GET erase)는 부모가 읽어 넘긴다.

const COUNT_LABELS: [keyof ErasurePreview["counts"], string][] = [
  ["sheet_entries", "작성한 표"],
  ["sheet_due_extensions", "마감 연장"],
  ["sheet_entry_versions", "저장 이력"],
  ["cell_notes", "셀 메모"],
  ["entry_attachments", "사진"],
  ["ai_threads", "AI 대화"],
  ["ai_messages", "AI 메시지"],
  ["notifications", "알림"],
  ["sessions", "로그인 기록"],
  ["remember_tokens", "기억한 기기"],
  ["student_link_members", "과목 묶음"],
];

type Props = {
  url: string;
  preview: ErasurePreview | null;
  onDone: (result: ErasureResult) => void;
  onError: (message: string) => void;
  onCancel: () => void;
};

export function EraseStudentDialog({ url, preview, onDone, onError, onCancel }: Props) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => {
    setTyped("");
    onCancel();
  };
  const confirm = async () => {
    setBusy(true);
    const result = await postJson<ErasureResult>(url, { confirm: typed });
    setBusy(false);
    setTyped("");
    if (result.ok) onDone(result.data);
    else onError(result.message ?? "삭제하지 못했습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.");
  };

  return (
    <ConfirmDialog
      open={preview !== null}
      title={preview ? `${studentLabel(preview.student)} 학생의 자료를 지울까요?` : ""}
      confirmLabel="영구 삭제"
      danger
      pending={busy}
      confirmDisabled={typed !== preview?.confirmText}
      onConfirm={() => void confirm()}
      onCancel={close}
    >
      {preview && (
        <>
          <p>학생과 아래 자료를 모두 지웁니다. 되돌릴 수 없습니다. 이미 내려받은 엑셀·zip 파일과 AI에 보낸 질문은 지워지지 않습니다.</p>
          <ul className="grid grid-cols-2 gap-x-4" data-testid="erase-counts">
            {COUNT_LABELS.map(([key, label]) => (
              <li key={key}>
                {label} {preview.counts[key]}건
              </li>
            ))}
          </ul>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>확인하려면 &quot;{preview.confirmText}&quot;를 그대로 입력하세요</span>
            <input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" className={INPUT} />
          </label>
        </>
      )}
    </ConfirmDialog>
  );
}
