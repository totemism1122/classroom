"use client";

import { useState } from "react";
import { postBytes, postJson, type ApiResult } from "@/lib/api-client";
import type { RosterPreview, RosterResult } from "@/modules/courses/roster";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 명단 올리기(ADR 0007): 번호·이름 두 열을 붙여넣거나 xlsx로 올리고, 미리보기(쓰기 없음)를 본 뒤 확정한다.
// 기존 번호는 이름만 붙고 코드는 그대로다. 새 번호만 코드가 발급되며, 그 코드는 확정 응답으로 부모에게만 전달된다(쪽지 화면).
// 명단에 없는 번호는 보고만 하고 자동으로 비활성화·삭제하지 않는다.

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type Props = {
  courseId: string;
  disabled: boolean;
  onApplied: (result: RosterResult) => void;
};

export function RosterImport({ courseId, disabled, onApplied }: Props) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<RosterPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  const hasInput = file !== null || text.trim() !== "";
  const base = `/api/admin/courses/${courseId}/students/roster`;

  const send = async <T,>(mode: "preview" | "apply"): Promise<ApiResult<T>> =>
    file ? postBytes<T>(`${base}?mode=${mode}`, await file.arrayBuffer(), XLSX_TYPE) : postJson<T>(`${base}?mode=${mode}`, { text });

  const changed = () => {
    setPreview(null);
    setError(null);
  };

  const runPreview = async () => {
    setPending(true);
    setError(null);
    setPreview(null);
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
    onApplied(result.data);
  };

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
          <textarea
            value={text}
            rows={5}
            disabled={disabled || pending || file !== null}
            onChange={(event) => {
              setText(event.target.value);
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
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null);
              changed();
            }}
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
            새 번호 {preview.added.length}명 · 이름 붙임·변경 {preview.renamed.length}명 · 변경 없음 {preview.unchanged}명 · 명단에 없는 번호 {preview.missing.length}개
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
          {preview.renamed.length > 0 && (
            <PreviewTable caption="이름이 붙거나 바뀌는 번호 (코드는 그대로)" heads={["번호", "지금", "바뀔 이름"]}>
              {preview.renamed.map((r) => (
                <tr key={r.number}>
                  <td className={TD}>{r.number}</td>
                  <td className={TD}>{r.from ?? "(이름 없음)"}</td>
                  <td className={TD}>{r.to}</td>
                </tr>
              ))}
            </PreviewTable>
          )}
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
          <div>
            <button type="button" onClick={runApply} disabled={disabled || pending || !preview.canApply} className={BTN_PRIMARY}>
              이 명단으로 확정
            </button>
          </div>
        </div>
      )}
    </section>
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
