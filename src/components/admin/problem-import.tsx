"use client";

import { useRef, useState } from "react";
import { GuardedLink } from "@/components/shell/guarded-link";
import { postBytes } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import type { ProblemImportPreview, ProblemImportResult } from "@/modules/problems/import";
import { PROBLEM_IMPORT_MAX_BYTES, PROBLEM_IMPORT_MAX_ROWS } from "@/modules/problems/import-limits";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 문항 xlsx 일괄 등록 화면(이슈 #53, ADR 0018 이력 #53): 양식 내려받기 → 파일 선택 → 미리보기(쓰기 없음, 행별 오류) → 확정.
// 오류 행이 하나라도 있으면 확정할 수 없다(서버도 전체를 거부한다). 새 문항은 비공개로 들어간다. 그림은 받지 않는다(편집기에서 추가).
// 고른 파일은 고른 순간 바이트로 읽어 두고 미리보기와 확정에 같은 바이트를 보낸다(그 사이 파일이 바뀌어도 두 내용이 같다).

export type ImportCourse = { id: string; label: string; year: number; readOnly: boolean };
export type ImportUnit = { id: string; chapter: string; section: string; title: string };

const DIFFICULTY_LABEL = { low: "하", mid: "중", high: "상" } as const;

export function ProblemImport({ course, unit }: { course: ImportCourse; unit: ImportUnit }) {
  const hydrated = useHydrated(); // 하이드레이션 전에는 파일 선택이 state에 반영되지 않으므로 잠가 둔다(이슈 #24)
  const [file, setFile] = useState<{ name: string; bytes: ArrayBuffer } | null>(null);
  const readToken = useRef(0);
  const [preview, setPreview] = useState<ProblemImportPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  const base = `/api/admin/courses/${course.id}/units/${unit.id}/problems`;
  const disabled = course.readOnly || !hydrated || pending;
  const fail = (text: string) => setMessage({ kind: "error", text });

  const resetFile = () => {
    setFile(null);
    setFileInputKey((key) => key + 1);
  };

  const pickFile = async (picked: File | null) => {
    const token = ++readToken.current;
    setPreview(null);
    setMessage(null);
    setFile(null);
    if (!picked) return;
    if (picked.size > PROBLEM_IMPORT_MAX_BYTES) {
      setFileInputKey((key) => key + 1);
      fail("파일이 1MB를 넘습니다. 문항 수를 줄여 나누어 올려 주세요.");
      return;
    }
    try {
      const bytes = await picked.arrayBuffer();
      if (token === readToken.current) setFile({ name: picked.name, bytes });
    } catch {
      if (token !== readToken.current) return;
      setFileInputKey((key) => key + 1);
      fail("파일을 읽지 못했습니다. 파일을 다시 골라 주세요.");
    }
  };

  const runPreview = async () => {
    if (!file) return;
    setPending(true);
    setMessage(null);
    setPreview(null);
    const result = await postBytes<ProblemImportPreview>(`${base}/import?mode=preview`, file.bytes, XLSX_CONTENT_TYPE);
    setPending(false);
    if (!result.ok) return fail(result.message ?? "미리보기를 만들지 못했습니다. 다시 시도해 주세요.");
    setPreview(result.data);
  };

  const runApply = async () => {
    if (!file) return;
    setPending(true);
    setMessage(null);
    const result = await postBytes<ProblemImportResult>(`${base}/import?mode=apply`, file.bytes, XLSX_CONTENT_TYPE);
    setPending(false);
    if (!result.ok) return fail(result.message ?? "문항을 등록하지 못했습니다. 다시 시도해 주세요.");
    const { counts } = result.data;
    setPreview(null);
    resetFile();
    setMessage({ kind: "ok", text: `문항 ${result.data.created}개를 비공개로 등록했습니다(하 ${counts.low} · 중 ${counts.mid} · 상 ${counts.high}). 편집기에서 확인한 뒤 공개하세요.` });
  };

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">문항 일괄 등록</h1>
      <p className="mt-1 text-fg-muted">
        {course.label} · {course.year}학년도 · {unit.chapter} {unit.section} {unit.title}
      </p>

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도라 문항을 등록할 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <section aria-labelledby="import-heading" className={`${CARD} mt-6`}>
        <h2 id="import-heading" className="text-xl font-semibold">
          엑셀(.xlsx)로 올리기
        </h2>
        <ol className="mt-2 list-decimal pl-5 text-fg-muted">
          <li>양식을 내려받아 문항을 한 줄에 하나씩 적습니다(예시 행은 지우거나 고쳐 쓰세요).</li>
          <li>
            파일을 고르고 미리보기에서 오류를 확인합니다. 오류가 한 줄이라도 있으면 아무것도 등록되지 않습니다. 한 번에 {PROBLEM_IMPORT_MAX_ROWS}문항, 1MB까지입니다.
          </li>
          <li>수식 셀은 받지 않고, 그림은 등록한 뒤 편집기에서 추가합니다. 등록한 문항은 비공개로 시작합니다.</li>
        </ol>
        <div className="mt-3 flex flex-col gap-3">
          <div>
            <a href={`${base}/template.xlsx`} download className={BTN}>
              양식 내려받기
            </a>
          </div>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>문항 파일 (.xlsx)</span>
            <input
              key={fileInputKey}
              type="file"
              accept={`.xlsx,${XLSX_CONTENT_TYPE}`}
              disabled={disabled}
              onChange={(event) => void pickFile(event.target.files?.[0] ?? null)}
              className={`${INPUT} py-2`}
            />
          </label>
          <div>
            <button type="button" onClick={runPreview} disabled={disabled || !file} className={BTN}>
              미리보기
            </button>
          </div>
        </div>
      </section>

      {preview && (
        <section aria-label="등록 미리보기" className={`${CARD} mt-6 flex flex-col gap-3`}>
          <p data-testid="import-summary" className="font-semibold">
            등록할 문항 {preview.rows.length}개 (하 {preview.counts.low} · 중 {preview.counts.mid} · 상 {preview.counts.high}) · 오류 {preview.issues.length}건
          </p>
          {preview.issues.length > 0 && (
            <div role="alert" className="rounded border border-danger p-3">
              <p className="font-semibold text-danger">고쳐야 할 줄이 있습니다. 고친 뒤 파일을 다시 골라 미리보기를 눌러 주세요.</p>
              <ul data-testid="import-issues" className="mt-1 list-disc pl-5">
                {preview.issues.map((issue, index) => (
                  <li key={`${index}-${issue.line}-${issue.message}`}>
                    {issue.line}행: {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.rows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-cell">
                <caption className="pb-1 text-left font-semibold">등록될 문항 (오류가 없는 줄)</caption>
                <thead>
                  <tr>
                    {["행", "난이도", "등록 후 번호", "본문", "정답", "해설"].map((head) => (
                      <th key={head} scope="col" className={TH}>
                        {head}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row) => (
                    <tr key={row.line} data-testid="import-row">
                      <td className={TD}>{row.line}</td>
                      <td className={TD}>{DIFFICULTY_LABEL[row.difficulty]}</td>
                      <td className={TD}>{row.sort}</td>
                      <td className={TD}>{row.bodyExcerpt}</td>
                      <td className={TD}>{row.answerExcerpt || "-"}</td>
                      <td className={TD}>{row.solutionExcerpt || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview.rows.length === 0 && preview.issues.length === 0 && <p>등록할 문항이 없습니다. 양식의 둘째 줄부터 문항을 적어 주세요.</p>}
          <div>
            <button type="button" onClick={runApply} disabled={disabled || !preview.canApply} className={BTN_PRIMARY}>
              이 문항들 등록
            </button>
          </div>
        </section>
      )}
    </>
  );
}
