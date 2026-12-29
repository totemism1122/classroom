"use client";

import { History } from "lucide-react";
import { useEffect, useState } from "react";
import { formatSeoulDateTime } from "@/lib/format";
import type { SaveSnapshot } from "@/modules/sheets/client/autosave";
import type { RowData } from "@/modules/sheets/client/changes";
import { fetchVersion, fetchVersions, restoreEntry, type VersionItem, type VersionPreview } from "@/modules/sheets/client/http";
import type { EntryView } from "@/modules/sheets/entries";
import type { SheetColumn } from "@/modules/sheets/types";
import { useDialogFocus } from "./use-dialog-focus";

// 「이전 저장본」(ADR 0035, 이슈 259): 목록 → 되돌린 결과 미리 보기 → 확인 → 되돌리기. 쓰기와 검사는 서버가 자동 저장과 같게 한다.

const BTN = "inline-flex min-h-touch items-center justify-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

const ROW_NOTE = { photo: "사진은 지금 그대로입니다", kept: "이 행은 남습니다", recreated: "이 행의 사진은 되살릴 수 없습니다" };

/** 저장을 끝내지 못했으면 되돌리지 않는다(ADR 0035 5절). 막는 이유, 없으면 null. */
export function restoreBlocked(snapshot: Pick<SaveSnapshot, "state" | "unsaved" | "choice">, uploading: boolean): string | null {
  if (uploading) return "사진이 올라가는 중입니다. 끝난 뒤에 되돌려 주세요.";
  if (snapshot.choice) return "올리기·버리기를 먼저 골라 주세요.";
  if (snapshot.state === "elsewhere") return "다른 탭에 저장하지 않은 글이 있습니다. 그 탭을 먼저 확인해 주세요.";
  if (snapshot.unsaved || snapshot.state === "offline") return "저장하지 못한 내용이 있어 되돌릴 수 없습니다. 저장 상태를 확인해 주세요.";
  return null;
}

export function shownValue(column: SheetColumn, value: unknown): string {
  if (column.type === "image") return Array.isArray(value) && value.length > 0 ? `사진 ${value.length}장` : "(비어 있음)";
  if (value === undefined || value === null || value === "") return "(비어 있음)";
  if (column.type === "checkbox") return value ? "체크함" : "체크 안 함";
  if (column.type === "problem_ref") {
    const ref = value as { state?: string; summary?: string };
    return ref.summary ?? (ref.state === "hidden" ? "비공개 문항" : "삭제된 문항");
  }
  return String(value);
}

type Props = {
  courseId: string;
  studentId: string;
  entryId: string;
  columns: SheetColumn[];
  /** 화면의 표와 같은 행 목록(고정 행은 빈 행까지) */
  rowsOf: (rows: RowData[]) => RowData[];
  /** 지금 쓸 수 있는 상태인가. 아니면 보기만 한다 */
  editable: boolean;
  /** 남은 변경을 먼저 저장한다. 끝내지 못하면 이유를 돌려준다 */
  saveFirst: () => Promise<string | null>;
  onRestored: (entry: EntryView) => void;
  /** 서버의 지금 내용을 읽어 기준을 맞춘다. 읽지 못하면 false */
  reread: () => Promise<boolean>;
  onSessionChanged: () => void;
};

export function RestoreHistory(props: Props) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        onClick={() => {
          setNotice(null);
          setOpen(true);
        }}
        className={BTN}
      >
        <History aria-hidden className="size-4" />
        이전 저장본
      </button>
      {notice && (
        <p role="status" data-testid="restore-notice">
          {notice}
        </p>
      )}
      {open && (
        <RestoreDialog
          {...props}
          onClose={(message) => {
            setOpen(false);
            setNotice(message ?? null);
          }}
        />
      )}
    </div>
  );
}

function RestoreDialog({ courseId, studentId, entryId, columns, rowsOf, editable, saveFirst, onRestored, reread, onSessionChanged, onClose }: Props & { onClose: (notice?: string) => void }) {
  const [versions, setVersions] = useState<VersionItem[] | null>(null);
  const [preview, setPreview] = useState<(VersionPreview & { id: string }) | null>(null);
  const [busy, setBusy] = useState(true); // 열리자마자 목록을 읽는다
  const [error, setError] = useState<string | null>(null);
  // 서버의 지금 내용을 아직 읽지 못했다: 읽을 때까지 창이 입력을 막는다.
  const [stale, setStale] = useState<string | null>(null);
  const locked = busy || stale !== null;
  const close = () => {
    if (!locked) onClose();
  };
  const { sectionRef, onKeyDown } = useDialogFocus(close);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    await action();
    setBusy(false);
  };
  useEffect(() => {
    void (async () => {
      await saveFirst(); // 목록과 미리 보기가 지금 내용을 보게 한다. 막는 이유는 되돌릴 때 말한다
      const result = await fetchVersions(courseId, studentId, entryId);
      if (result.ok) setVersions(result.data.versions);
      else setError(result.message ?? "저장본을 불러오지 못했습니다.");
      setBusy(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 열릴 때 한 번만
  }, []);

  const show = (versionId: string) =>
    run(async () => {
      const result = await fetchVersion(courseId, studentId, entryId, versionId);
      if (result.ok) setPreview({ ...result.data, id: versionId });
      else setError(result.message ?? "저장본을 불러오지 못했습니다.");
    });

  const catchUp = async (message: string) => {
    setStale(message);
    if (await reread()) onClose(message);
  };

  const restore = (target: VersionPreview & { id: string }) => {
    if (!window.confirm("이 시각의 내용으로 바꿀까요? 사진은 바뀌지 않습니다. 지금 내용도 저장본으로 남습니다.")) return;
    void run(async () => {
      const blocked = await saveFirst();
      if (blocked) return setError(blocked);
      const result = await restoreEntry(courseId, studentId, entryId, target.id, target.version);
      if (result.kind === "ok") {
        onRestored(result.entry);
        return onClose("저장본의 내용으로 바꿨습니다.");
      }
      if (result.kind === "conflict") return catchUp("그사이 내용이 바뀌어 최신 내용을 불러왔습니다.");
      if (result.kind === "unknown") return catchUp("되돌렸는지 확인하지 못해 서버의 지금 내용을 불러왔습니다.");
      if (result.kind === "session_changed") {
        onSessionChanged();
        return onClose();
      }
      setError(result.message);
    });
  };

  const rows = preview ? rowsOf(preview.rows) : [];
  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="이전 저장본 창 닫기" className="absolute inset-0 bg-fg/40" onClick={close} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="이전 저장본" data-testid="restore-dialog" className="absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg outline-none">
        <h2 className="font-semibold">{preview ? `${formatSeoulDateTime(preview.savedAt)}의 내용으로 되돌리면` : "이전 저장본"}</h2>
        {error && (
          <p role="alert" className="rounded border border-danger p-3 text-danger">
            {error}
          </p>
        )}
        {stale !== null ? (
          <>
            <p role="alert">{busy ? "최신 내용을 불러오는 중입니다." : "최신 내용을 불러오지 못했습니다. 연결을 확인하고 다시 불러와 주세요."}</p>
            <button type="button" disabled={busy} onClick={() => void run(() => catchUp(stale))} className={BTN_PRIMARY}>
              다시 불러오기
            </button>
          </>
        ) : preview ? (
          <>
            {preview.tooManyRows && <p role="alert" className="text-danger">행이 500개를 넘어 되돌릴 수 없습니다.</p>}
            {preview.tooLarge && <p role="alert" className="text-danger">내용이 너무 커서 되돌릴 수 없습니다.</p>}
            {preview.skipped.length > 0 && (
              <div className="rounded border border-warning p-3 text-warning">
                <p className="font-semibold">지금 그대로 두는 칸:</p>
                <ul className="list-disc pl-5">
                  {preview.skipped.map((s) => (
                    <li key={`${s.rowNumber}|${s.label}`}>
                      {s.rowNumber}번째 행 {s.label}: {s.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ol className="flex flex-col gap-2">
              {rows.map((row, i) => (
                <li key={row.id} className="rounded border border-line p-3">
                  <p className="font-semibold">{i + 1}번째 행</p>
                  <dl>
                    {columns.map((column) => (
                      <div key={column.key} className="flex gap-2">
                        <dt className="shrink-0 text-fg-muted">{column.label}</dt>
                        <dd className="min-w-0 whitespace-pre-wrap break-words">{shownValue(column, row.cells[column.key])}</dd>
                      </div>
                    ))}
                  </dl>
                  {preview.rowNotes[row.id] && <p className="text-fg-muted">{ROW_NOTE[preview.rowNotes[row.id]]}</p>}
                </li>
              ))}
            </ol>
            {rows.length === 0 && <p>행이 없습니다.</p>}
            {!editable && <p className="text-fg-muted">지금은 쓸 수 없는 상태라 보기만 할 수 있습니다.</p>}
            <div className="flex flex-wrap justify-end gap-3">
              <button type="button" disabled={busy} onClick={() => setPreview(null)} className={BTN}>
                목록으로
              </button>
              <button type="button" disabled={busy || !editable || preview.tooManyRows || preview.tooLarge} onClick={() => restore(preview)} className={BTN_PRIMARY}>
                {busy ? "되돌리는 중…" : "이 내용으로 되돌리기"}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="text-fg-muted">약 10분 간격으로 남은 내용입니다. 그 사이에 쓰고 지운 글은 목록에 없을 수 있습니다.</p>
            {versions === null && busy && <p role="status">불러오는 중입니다.</p>}
            {versions?.length === 0 && <p>아직 남은 저장본이 없습니다.</p>}
            <ul className="flex flex-col gap-2">
              {versions?.map((v) => (
                <li key={v.id}>
                  <button type="button" disabled={busy} onClick={() => void show(v.id)} className={`${BTN} w-full justify-start`}>
                    {formatSeoulDateTime(v.savedAt)}
                    {v.submitted ? " · 제출할 때" : v.beforeRestore ? " · 되돌리기 직전" : ""}
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <button type="button" onClick={close} className={BTN_PRIMARY}>
                닫기
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
