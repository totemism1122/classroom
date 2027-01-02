"use client";

import { useRef, useState } from "react";
import { SteadyTextarea } from "@/components/steady-textarea";
import { postBytes, postJson, type ApiResult } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import type { RosterPreview, RosterResult } from "@/modules/courses/roster";
import { ROSTER_MAX_BYTES } from "@/modules/courses/roster-parse";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 명단 올리기(ADR 0007): 번호·이름 두 열을 붙여넣거나 xlsx로 올리고, 미리보기(쓰기 없음)를 본 뒤 확정한다.
// 기존 번호는 이름만 붙고 코드는 그대로다. 새 번호만 코드가 발급되며, 그 코드는 확정 응답으로 부모에게만 전달된다(쪽지 화면).
// 명단에 없는 번호는 보고만 하고 자동으로 비활성화·삭제하지 않는다.

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type Props = {
  courseId: string;
  disabled: boolean;
  /** unseen: 확정 응답의 이름 변경 중 미리보기에 없던 것(미리보기 뒤에 명단이 바뀐 경우) */
  onApplied: (result: RosterResult, unseen: RosterResult["renamed"]) => void;
};

export function RosterImport({ courseId, disabled: parentDisabled, onApplied }: Props) {
  // 하이드레이션 전에는 붙여넣기·파일 선택이 state에 반영되지 않으므로 잠가 둔다(이슈 #24)
  const hydrated = useHydrated();
  const disabled = parentDisabled || !hydrated;
  const [text, setText] = useState("");
  // 고른 xlsx는 고른 순간 바이트로 읽어 두고 미리보기와 확정에 같은 바이트를 보낸다(그 사이 파일이 바뀌어도 미리보기와 확정 내용이 같다).
  const [file, setFile] = useState<{ name: string; bytes: ArrayBuffer } | null>(null);
  const readToken = useRef(0);
  const [preview, setPreview] = useState<RosterPreview | null>(null);
  const [renameConfirmed, setRenameConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  const hasInput = file !== null || text.trim() !== "";
  const base = `/api/admin/courses/${courseId}/students/roster`;

  const send = <T,>(mode: "preview" | "apply"): Promise<ApiResult<T>> =>
    file ? postBytes<T>(`${base}?mode=${mode}`, file.bytes, XLSX_TYPE) : postJson<T>(`${base}?mode=${mode}`, { text });

  const pickFile = async (picked: File | null) => {
    const token = ++readToken.current;
    changed();
    setFile(null);
    if (!picked) return;
    if (picked.size > ROSTER_MAX_BYTES) {
      setFileInputKey((k) => k + 1);
      setError("파일이 1MB를 넘습니다. 번호와 이름 두 열만 있는 명단 파일을 올려 주세요.");
      return;
    }
    try {
      const bytes = await picked.arrayBuffer();
      if (token === readToken.current) setFile({ name: picked.name, bytes });
    } catch {
      if (token !== readToken.current) return;
      setFileInputKey((k) => k + 1);
      setError("파일을 읽지 못했습니다. 파일을 다시 골라 주세요.");
    }
  };

  const changed = () => {
    setPreview(null);
    setError(null);
  };

  const runPreview = async () => {
    setPending(true);
    setError(null);
    setPreview(null);
    setRenameConfirmed(false);
    const result = await send<RosterPreview & { mode: string }>("preview");
    setPending(false);
    if (!result.ok) {
      setError(result.message ?? "미리보기를 만들지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    setPreview(result.data);
  };

  const runApply = async () => {
    setPending(true);
    setError(null);
    const result = await send<RosterResult & { mode: string }>("apply");
    setPending(false);
    if (!result.ok) {
      setError(result.message ?? "명단을 반영하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    setText("");
    setFile(null);
    setFileInputKey((k) => k + 1);
    setPreview(null);
    const unseen = result.data.renamed.filter((r) => r.from !== null && !changedNames.some((c) => c.number === r.number && c.from === r.from));
    onApplied(result.data, unseen);
  };

  // 빈 자리에 이름 붙이기(from 없음)와 이미 있는 학생의 이름 변경을 나눈다. 뒤쪽은 막지 않되 한 번 더 확인받는다(이슈 192)
  const named = preview?.renamed.filter((r) => r.from === null) ?? [];
  const changedNames = preview?.renamed.filter((r) => r.from !== null) ?? [];
  const needsConfirm = changedNames.length > 0 && !renameConfirmed;

  return (
    <section aria-labelledby="roster-heading" className={CARD}>
      <h2 id="roster-heading" className="text-xl font-semibold">
        명단 올리기
      </h2>
      <p className="mt-1 text-fg-muted">
        번호와 이름 두 열을 엑셀(.xlsx)로 올리거나 붙여넣으세요. 이미 발급된 번호는 이름만 붙고 코드는 바뀌지 않습니다.
      </p>
      <div className="mt-3 flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className={LABEL}>붙여넣기 (한 줄에 번호, 이름)</span>
          <SteadyTextarea
            value={text}
            rows={5}
            disabled={disabled || pending || file !== null}
            onChange={(next) => {
              setText(next);
              changed();
            }}
            className={`${INPUT} py-2 font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={LABEL}>또는 엑셀 파일 (.xlsx)</span>
          <input
            key={fileInputKey}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            disabled={disabled || pending}
            onChange={(event) => void pickFile(event.target.files?.[0] ?? null)}
            className={`${INPUT} py-2`}
          />
        </label>
        <div>
          <button type="button" onClick={runPreview} disabled={disabled || pending || !hasInput} className={BTN}>
            미리보기
          </button>
        </div>
      </div>

      <p role="alert" className={error ? "mt-3 text-danger" : "sr-only"}>
        {error}
      </p>

      {preview && (
        <div aria-label="명단 미리보기" role="region" className="mt-4 flex flex-col gap-3">
          <p data-testid="roster-summary" className="font-semibold">
            새 번호 {preview.added.length}명 · 이름 붙임 {named.length}명 · 이름 변경 {changedNames.length}명 · 변경 없음 {preview.unchanged}명 · 명단에 없는 번호 {preview.missing.length}개
          </p>
          {preview.issues.length > 0 && (
            <div role="alert" className="rounded border border-danger p-3">
              <p className="font-semibold text-danger">고쳐야 할 줄이 있습니다. 고친 뒤 다시 미리보기를 눌러 주세요.</p>
              <ul className="mt-1 list-disc pl-5">
                {preview.issues.map((issue) => (
                  <li key={`${issue.line}-${issue.message}`}>
                    {issue.line}줄: {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {changedNames.length > 0 && (
            <div className="rounded border border-danger p-3">
              <div role="alert" className="mb-2">
                <p className="font-semibold text-danger">이미 있는 학생의 이름이 바뀝니다.</p>
                <p className="mt-1">새 학생이라면 아직 쓰지 않은 번호를 쓰세요. 기록과 코드는 이전 학생의 것이 그대로 남습니다.</p>
              </div>
              <PreviewTable caption="이름이 바뀌는 학생" heads={["번호", "지금", "바뀔 이름"]}>
                {changedNames.map((r) => (
                  <RenameRow key={r.number} row={r} />
                ))}
              </PreviewTable>
            </div>
          )}
          {named.length > 0 && (
            <PreviewTable caption="이름이 붙는 번호 (코드는 그대로)" heads={["번호", "지금", "붙일 이름"]}>
              {named.map((r) => (
                <RenameRow key={r.number} row={r} />
              ))}
            </PreviewTable>
          )}
          {named.some((r) => r.inactive) && <p className="text-danger">비활성 번호는 로그인할 수 없습니다. 활성화하거나 다른 번호를 쓰세요.</p>}
          {preview.added.length > 0 && (
            <PreviewTable caption="새로 추가되는 번호 (코드가 새로 발급됩니다)" heads={["번호", "이름"]}>
              {preview.added.map((r) => (
                <tr key={r.number}>
                  <td className={TD}>{r.number}</td>
                  <td className={TD}>{r.name}</td>
                </tr>
              ))}
            </PreviewTable>
          )}
          {preview.missing.length > 0 && (
            <PreviewTable caption="명단에 없는 번호 (보고만 합니다. 자동으로 비활성화하거나 지우지 않습니다)" heads={["번호", "지금 이름"]}>
              {preview.missing.map((r) => (
                <tr key={r.number}>
                  <td className={TD}>{r.number}</td>
                  <td className={TD}>{r.name ?? "(이름 없음)"}</td>
                </tr>
              ))}
            </PreviewTable>
          )}
          {preview.canApply && changedNames.length > 0 && (
            <label className="flex min-h-touch items-center gap-2 font-semibold">
              <input type="checkbox" checked={renameConfirmed} disabled={disabled || pending} onChange={(event) => setRenameConfirmed(event.target.checked)} className="size-5" />
              위 {changedNames.length}명의 이름이 바뀌는 것이 맞습니다 (같은 학생의 이름을 고치는 경우).
            </label>
          )}
          <div>
            <button type="button" onClick={runApply} disabled={disabled || pending || !preview.canApply || needsConfirm} className={BTN_PRIMARY}>
              이 명단으로 확정
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function RenameRow({ row }: { row: RosterPreview["renamed"][number] }) {
  return (
    <tr>
      <td className={TD}>{row.number}</td>
      <td className={TD}>
        {row.from ?? "(이름 없음)"}
        {row.inactive && <span className="ml-2 rounded border border-line px-2 text-head font-normal text-fg-muted">비활성</span>}
      </td>
      <td className={TD}>{row.to}</td>
    </tr>
  );
}

function PreviewTable({ caption, heads, children }: { caption: string; heads: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-cell">
        <caption className="pb-1 text-left font-semibold">{caption}</caption>
        <thead>
          <tr>
            {heads.map((h) => (
              <th key={h} scope="col" className={TH}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
