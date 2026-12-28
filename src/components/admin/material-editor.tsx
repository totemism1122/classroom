"use client";

import { ArrowDown, ArrowUp, FileText, Link2, RefreshCw, Trash2, TriangleAlert, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { deleteRequest, getJson, patchJson, postBytes, postEmpty, postJson, type ApiFailure } from "@/lib/api-client";
import { CATEGORY_LABELS, KIND_LABELS, MATERIAL_CATEGORIES } from "@/lib/material-kinds";
import { useHydrated } from "@/lib/use-hydrated";
import { MAX_BODY_LENGTH, MAX_FILE_TITLE_LENGTH, MAX_TITLE_LENGTH } from "@/modules/materials/limits";
import type { FileView, MaterialDetail } from "@/modules/materials/service";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL } from "./ui";

// 자료 작성·수정(이슈 #49, ADR 0018). 새 자료는 저장하기 전까지 첨부를 대기열에 모아 두었다가 저장할 때 자료를 만든 뒤 차례로 올린다.
// 이미 저장된 자료는 첨부를 붙이는 즉시 서버에 올라간다(파일 하나 = 요청 하나, `POST …/materials/:id/files?name=`). 올린 파일은 그 요청에서 바로 자료에 붙으므로 붙이지 못한 고아 파일이 생기지 않는다.
// 서버가 형식·크기를 판정한다. 화면은 확장자와 크기만 먼저 걸러 불필요한 전송을 막는다.

const DOCUMENT_ACCEPT = ".pdf,.docx,.xlsx,.hwp,.hwpx";
const DOCUMENT_EXTENSIONS = new Set(["pdf", "docx", "xlsx", "hwp", "hwpx"]);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // ADR 0018 3절: 문서 50MiB

const extensionOf = (name: string) => name.slice(name.lastIndexOf(".") + 1).toLowerCase();

/** 올리기 전에 화면에서 거를 수 있는 오류. 없으면 null. */
function clientFileProblem(file: File): string | null {
  if (!DOCUMENT_EXTENSIONS.has(extensionOf(file.name)) || !file.name.includes(".")) return "pdf·docx·xlsx·hwp·hwpx 파일만 올릴 수 있습니다.";
  if (file.size === 0) return "빈 파일입니다.";
  if (file.size > MAX_UPLOAD_BYTES) return "파일이 50MB를 넘습니다.";
  return null;
}

const failureText = (failure: ApiFailure, fallback: string) =>
  failure.status === 0 ? "서버에 연결하지 못했습니다. 연결을 확인하고 다시 시도해 주세요." : (failure.message ?? fallback);

/** 첨부 한 줄의 상태 안내(변환 상태·공개 검사 결과). 없으면 null. */
export function fileNotice(file: FileView): { kind: "warn" | "info"; text: string } | null {
  if (file.kind === "gdoc_link") {
    if (file.linkPublic === false) {
      return {
        kind: "warn",
        text: "문서가 공개되어 있지 않습니다. 학생에게는 로그인 화면이 보입니다. 구글 문서에서 공유 설정을 「링크가 있는 모든 사용자」로 바꾼 뒤 다시 확인해 주세요. (학교 계정에만 공유된 문서는 학교 계정으로 로그인한 기기에서는 열립니다.)",
      };
    }
    if (file.linkPublic === null) return { kind: "warn", text: "공개 여부를 확인하지 못했습니다. 다시 확인해 주세요." };
    return { kind: "info", text: "공개 문서입니다." };
  }
  if (file.blob?.status === "queued") return { kind: "info", text: "pdf로 변환하는 중입니다. 변환이 끝나기 전에는 원본만 받을 수 있습니다." };
  if (file.blob?.status === "ready") return { kind: "info", text: "pdf 변환이 끝났습니다." };
  if (file.blob?.status === "failed") return { kind: "warn", text: "pdf 변환에 실패했습니다. 학생은 원본 파일만 받을 수 있습니다." };
  return null;
}

type QueuedUpload = { key: number; file: File };
type QueuedLink = { key: number; url: string };
type Working = { key: string; name: string; state: "uploading" | "error"; message?: string };

type Props = {
  courseId: string;
  readOnly: boolean;
  /** 수정이면 불러온 자료, 새 글이면 null */
  initial: MaterialDetail | null;
  /** 자료·첨부가 서버에서 바뀐 뒤(목록을 다시 불러오라는 신호) */
  onChanged: () => void | Promise<void>;
  /** 저장을 마치고 닫을 때(text는 목록 위 안내 문구) */
  onDone: (text: string) => void;
  onCancel: () => void;
  /** 저장하지 않은 내용이 있는지(떠나기 경고용) */
  onDirty: (dirty: boolean) => void;
};

export function MaterialEditor({ courseId, readOnly, initial, onChanged, onDone, onCancel, onDirty }: Props) {
  const hydrated = useHydrated(); // 서버 렌더된 입력·버튼은 하이드레이션이 끝나야 쓸 수 있다(이슈 #24·#42)
  const [saved, setSaved] = useState<MaterialDetail | null>(initial);
  const [category, setCategory] = useState(initial?.category ?? null); // 새 글은 미리 골라 두지 않는다(ADR 0026)
  const [title, setTitle] = useState(initial?.title ?? "");
  const [bodyMd, setBodyMd] = useState(initial?.bodyMd ?? "");
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [published, setPublished] = useState(initial?.published ?? false);
  const [files, setFiles] = useState<FileView[]>(initial?.files ?? []);
  const [queue, setQueue] = useState<QueuedUpload[]>([]);
  const [queuedLinks, setQueuedLinks] = useState<QueuedLink[]>([]);
  const [linkText, setLinkText] = useState("");
  const [working, setWorking] = useState<Working[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pickerKey, setPickerKey] = useState(0);
  const counter = useRef(0);

  const base = `/api/admin/courses/${courseId}/materials`;
  const disabled = readOnly || busy || !hydrated;
  const dirty =
    queue.length > 0 ||
    queuedLinks.length > 0 ||
    (saved === null ? category !== null || title !== "" || bodyMd !== "" : category !== saved.category || title !== saved.title || bodyMd !== saved.bodyMd || pinned !== saved.pinned || published !== saved.published);
  useEffect(() => onDirty(dirty), [onDirty, dirty]);

  // hwp는 학생 기기에서 열리지 않을 수 있어 pdf를 함께 올리도록 안내한다.
  const hasHwp = files.some((f) => f.kind === "hwp") || queue.some((q) => ["hwp", "hwpx"].includes(extensionOf(q.file.name)));
  const hasPdf = files.some((f) => f.kind === "pdf") || queue.some((q) => extensionOf(q.file.name) === "pdf");
  const hwpWithoutPdf = hasHwp && !hasPdf;

  const refresh = async (materialId: string) => {
    const result = await getJson<{ material: MaterialDetail }>(`${base}/${materialId}`);
    if (result.ok) {
      setSaved(result.data.material);
      setFiles(result.data.material.files);
    }
    await onChanged();
  };

  // ---- 첨부: 저장된 자료에는 바로 올린다 ----
  const uploadFile = async (materialId: string, file: File): Promise<string | null> => {
    const key = `u${++counter.current}`;
    setWorking((rows) => [...rows, { key, name: file.name, state: "uploading" }]);
    const result = await postBytes<{ file: FileView }>(`${base}/${materialId}/files?name=${encodeURIComponent(file.name)}`, file, "application/octet-stream");
    if (result.ok) {
      setWorking((rows) => rows.filter((r) => r.key !== key));
      setFiles((rows) => [...rows, result.data.file]);
      return null;
    }
    const message = failureText(result, "올리지 못했습니다. 다시 시도해 주세요.");
    setWorking((rows) => rows.map((r) => (r.key === key ? { ...r, state: "error", message } : r)));
    return `${file.name}: ${message}`;
  };

  const attachLinkTo = async (materialId: string, url: string): Promise<string | null> => {
    const result = await postJson<{ file: FileView }>(`${base}/${materialId}/files`, { url });
    if (result.ok) {
      setFiles((rows) => [...rows, result.data.file]);
      return null;
    }
    return failureText(result, "링크를 붙이지 못했습니다. 다시 시도해 주세요.");
  };

  const addFiles = async (picked: File[]) => {
    setError(null);
    const accepted: File[] = [];
    const problems: string[] = [];
    for (const file of picked) {
      const problem = clientFileProblem(file);
      if (problem) problems.push(`${file.name}: ${problem}`);
      else accepted.push(file);
    }
    if (problems.length > 0) setError(problems.join(" "));
    if (accepted.length === 0) return;
    if (saved === null) {
      setQueue((rows) => [...rows, ...accepted.map((file) => ({ key: ++counter.current, file }))]);
      return;
    }
    setBusy(true);
    const failures: string[] = [];
    for (const file of accepted) {
      const failure = await uploadFile(saved.id, file); // 한 번에 하나씩(메모리·서버 부담을 줄인다)
      if (failure) failures.push(failure);
    }
    await refresh(saved.id);
    setBusy(false);
    if (failures.length > 0) setError(failures.join(" "));
  };

  const addLink = async () => {
    const url = linkText.trim();
    if (url === "") return;
    setError(null);
    if (saved === null) {
      setQueuedLinks((rows) => [...rows, { key: ++counter.current, url }]);
      setLinkText("");
      return;
    }
    setBusy(true);
    const failure = await attachLinkTo(saved.id, url);
    setBusy(false);
    if (failure) {
      setError(failure); // 입력은 그대로 둔다(고쳐서 다시 붙일 수 있게)
      return;
    }
    setLinkText("");
    await refresh(saved.id);
  };

  const move = async (index: number, delta: -1 | 1) => {
    if (!saved) return;
    const order = files.map((f) => f.id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    setBusy(true);
    setError(null);
    const result = await patchJson<{ files: FileView[] }>(`${base}/${saved.id}/files`, { order });
    setBusy(false);
    if (!result.ok) return setError(failureText(result, "순서를 바꾸지 못했습니다. 다시 시도해 주세요."));
    setFiles(result.data.files);
    await onChanged();
  };

  const rename = async (file: FileView) => {
    if (!saved) return;
    setBusy(true);
    setError(null);
    const result = await patchJson<{ file: FileView }>(`${base}/${saved.id}/files/${file.id}`, { title: titles[file.id] });
    setBusy(false);
    if (!result.ok) return setError(failureText(result, "이름을 바꾸지 못했습니다. 다시 시도해 주세요."));
    setFiles((rows) => rows.map((f) => (f.id === file.id ? result.data.file : f)));
    setTitles((rows) => Object.fromEntries(Object.entries(rows).filter(([id]) => id !== file.id)));
    await onChanged();
  };

  const remove = async (file: FileView) => {
    if (!saved) return;
    setBusy(true);
    setError(null);
    const result = await deleteRequest(`${base}/${saved.id}/files/${file.id}`);
    setBusy(false);
    if (!result.ok) return setError(failureText(result, "첨부를 지우지 못했습니다. 다시 시도해 주세요."));
    setFiles((rows) => rows.filter((f) => f.id !== file.id));
    await onChanged();
  };

  const recheck = async (file: FileView) => {
    if (!saved) return;
    setBusy(true);
    setError(null);
    const result = await postEmpty<{ file: FileView }>(`${base}/${saved.id}/files/${file.id}/recheck`);
    setBusy(false);
    if (!result.ok) {
      const wait = result.status === 429 && result.retryAfter ? ` 약 ${result.retryAfter}초 뒤에 다시 시도할 수 있습니다.` : "";
      return setError(failureText(result, "다시 확인하지 못했습니다.") + wait);
    }
    setFiles((rows) => rows.map((f) => (f.id === file.id ? result.data.file : f)));
    await onChanged();
  };

  // ---- 저장 ----
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (category === null) return;
    setError(null);
    setBusy(true);
    const isNew = saved === null;
    let material = saved;
    if (!material) {
      // 새 자료는 늘 비공개로 만든다. 첨부가 모두 붙은 뒤에만 공개한다(첨부가 빠진 채 학생에게 보이지 않게).
      const created = await postJson<{ material: MaterialDetail }>(base, { category, title, bodyMd, pinned, published: false });
      if (!created.ok) {
        setBusy(false);
        return setError(failureText(created, "저장하지 못했습니다. 다시 시도해 주세요."));
      }
      material = created.data.material;
      setSaved(material);
    }
    // 대기열의 첨부를 차례로 올린다. 실패한 것은 대기열에 남겨 다시 시도할 수 있게 한다.
    const failures: string[] = [];
    const leftFiles: QueuedUpload[] = [];
    for (const item of queue) {
      const failure = await uploadFile(material.id, item.file);
      if (failure) {
        failures.push(failure);
        leftFiles.push(item);
      }
    }
    const leftLinks: QueuedLink[] = [];
    for (const item of queuedLinks) {
      const failure = await attachLinkTo(material.id, item.url);
      if (failure) {
        failures.push(`${item.url}: ${failure}`);
        leftLinks.push(item);
      }
    }
    setQueue(leftFiles);
    setQueuedLinks(leftLinks);
    if (failures.length > 0) {
      await refresh(material.id);
      setBusy(false);
      setError(
        isNew
          ? `자료는 비공개로 저장했지만 첨부 일부를 붙이지 못했습니다. 남은 첨부를 확인하고 다시 저장하면 공개됩니다. ${failures.join(" ")}`
          : `첨부 일부를 붙이지 못해 변경한 내용은 아직 저장하지 않았습니다. ${failures.join(" ")}`,
      );
      return;
    }
    // 첨부가 모두 붙은 뒤에 제목·본문·고정·공개를 저장한다(새 자료는 이미 만들 때 보냈으므로 공개만 바꾼다).
    if (!isNew || published) {
      const result = await patchJson<{ material: MaterialDetail }>(`${base}/${material.id}`, { category, title, bodyMd, pinned, published });
      if (!result.ok) {
        await refresh(material.id);
        setBusy(false);
        return setError(`${isNew ? "자료는 비공개로 저장했지만 공개하지 못했습니다. " : ""}${failureText(result, "저장하지 못했습니다. 다시 시도해 주세요.")}`);
      }
    }
    await refresh(material.id);
    setBusy(false);
    onDone(!isNew ? "자료를 저장했습니다." : published ? "자료를 저장하고 공개했습니다." : "자료를 저장했습니다. 비공개 상태이니 확인한 뒤 공개해 주세요.");
  };

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (!disabled) void addFiles([...event.dataTransfer.files]);
  };

  return (
    <section aria-labelledby="editor-heading" className={`${CARD} mt-6`}>
      <h2 id="editor-heading" className="text-xl font-semibold">
        {saved ? "자료 수정" : "새 자료"}
      </h2>
      <form onSubmit={save} className="mt-3 flex flex-col gap-4">
        <fieldset disabled={disabled} className="contents">
          <fieldset>
            <legend className={LABEL}>분류 (학생 화면에서 나뉘는 탭)</legend>
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              {MATERIAL_CATEGORIES.map((value) => (
                <label key={value} className="flex min-h-touch items-center gap-2">
                  <input type="radio" name="category" value={value} required checked={category === value} onChange={() => setCategory(value)} className="size-5" />
                  {CATEGORY_LABELS[value]}
                </label>
              ))}
            </div>
            {category === null && <p className="text-fg-muted">분류를 골라야 저장할 수 있습니다.</p>}
          </fieldset>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>제목</span>
            <input type="text" value={title} maxLength={MAX_TITLE_LENGTH} required onChange={(event) => setTitle(event.target.value)} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>본문 (마크다운)</span>
            <textarea value={bodyMd} rows={8} maxLength={MAX_BODY_LENGTH} onChange={(event) => setBodyMd(event.target.value)} className={`${INPUT} py-2 font-mono`} />
          </label>
          <div className="flex flex-wrap gap-x-6 gap-y-1">
            <label className="flex min-h-touch items-center gap-2">
              <input type="checkbox" checked={pinned} onChange={(event) => setPinned(event.target.checked)} className="size-5" />
              목록 맨 위에 고정
            </label>
            <label className="flex min-h-touch items-center gap-2">
              <input type="checkbox" checked={published} onChange={(event) => setPublished(event.target.checked)} className="size-5" />
              학생에게 공개
            </label>
          </div>
          {!published && <p className="text-fg-muted">공개하기 전에는 학생에게 글도 첨부도 보이지 않습니다. 내용을 확인한 뒤 공개해 주세요.</p>}
        </fieldset>

        <section aria-labelledby="attach-heading" className="flex flex-col gap-3 rounded border border-line bg-bg-subtle p-4">
          <h3 id="attach-heading" className="text-lg font-semibold">
            첨부
          </h3>
          {saved === null && <p className="text-fg-muted">지금 고른 첨부는 저장할 때 함께 올라갑니다.</p>}

          <ul className="flex flex-col gap-2" aria-label="첨부 목록">
            {files.map((file, index) => {
              const status = fileNotice(file);
              const draft = titles[file.id];
              return (
                <li key={file.id} data-testid="attachment" className="rounded border border-line bg-bg p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {file.kind === "gdoc_link" || file.kind === "video_link" ? <Link2 aria-hidden className="size-5" /> : <FileText aria-hidden className="size-5" />}
                    <span className="text-head text-fg-muted">{KIND_LABELS[file.kind]}</span>
                    <input
                      type="text"
                      aria-label={`${file.title} 이름`}
                      value={draft ?? file.title}
                      maxLength={MAX_FILE_TITLE_LENGTH}
                      disabled={disabled}
                      onChange={(event) => setTitles((rows) => ({ ...rows, [file.id]: event.target.value }))}
                      className={`${INPUT} min-w-0 flex-1`}
                    />
                    {draft !== undefined && draft !== file.title && (
                      <button type="button" disabled={disabled || draft.trim() === ""} onClick={() => void rename(file)} className={BTN}>
                        이름 저장
                      </button>
                    )}
                    <button type="button" disabled={disabled || index === 0} onClick={() => void move(index, -1)} className={BTN} aria-label={`${file.title} 위로`}>
                      <ArrowUp aria-hidden className="size-5" />
                    </button>
                    <button type="button" disabled={disabled || index === files.length - 1} onClick={() => void move(index, 1)} className={BTN} aria-label={`${file.title} 아래로`}>
                      <ArrowDown aria-hidden className="size-5" />
                    </button>
                    {file.kind === "gdoc_link" && (
                      <button type="button" disabled={disabled} onClick={() => void recheck(file)} className={BTN} aria-label={`${file.title} 공개 여부 다시 확인`}>
                        <RefreshCw aria-hidden className="size-5" />
                        다시 확인
                      </button>
                    )}
                    <button type="button" disabled={disabled} onClick={() => void remove(file)} className={BTN} aria-label={`${file.title} 첨부 지우기`}>
                      <Trash2 aria-hidden className="size-5" />
                      지우기
                    </button>
                  </div>
                  {status && (
                    <p className={`mt-2 flex items-start gap-2 ${status.kind === "warn" ? "text-warning" : "text-fg-muted"}`} data-testid="attachment-status">
                      {status.kind === "warn" && <TriangleAlert aria-hidden className="mt-1 size-5 shrink-0" />}
                      {status.text}
                    </p>
                  )}
                </li>
              );
            })}
            {queue.map((item) => (
              <li key={item.key} data-testid="queued-attachment" className="flex flex-wrap items-center gap-2 rounded border border-dashed border-line-strong bg-bg p-3">
                <FileText aria-hidden className="size-5" />
                <span className="min-w-0 flex-1 break-all">{item.file.name}</span>
                <span className="text-fg-muted">저장하면 올라갑니다</span>
                <button type="button" disabled={disabled} onClick={() => setQueue((rows) => rows.filter((r) => r.key !== item.key))} className={BTN} aria-label={`${item.file.name} 빼기`}>
                  빼기
                </button>
              </li>
            ))}
            {queuedLinks.map((item) => (
              <li key={item.key} data-testid="queued-attachment" className="flex flex-wrap items-center gap-2 rounded border border-dashed border-line-strong bg-bg p-3">
                <Link2 aria-hidden className="size-5" />
                <span className="min-w-0 flex-1 break-all">{item.url}</span>
                <span className="text-fg-muted">저장하면 붙습니다</span>
                <button type="button" disabled={disabled} onClick={() => setQueuedLinks((rows) => rows.filter((r) => r.key !== item.key))} className={BTN} aria-label={`${item.url} 빼기`}>
                  빼기
                </button>
              </li>
            ))}
            {working.map((row) => (
              <li key={row.key} role={row.state === "error" ? "alert" : "status"} className={`rounded border p-3 ${row.state === "error" ? "border-danger text-danger" : "border-line"}`}>
                {row.state === "uploading" ? `${row.name} 올리는 중…` : `${row.name}: ${row.message}`}
              </li>
            ))}
            {files.length === 0 && queue.length === 0 && queuedLinks.length === 0 && working.length === 0 && <li className="text-fg-muted">아직 첨부가 없습니다.</li>}
          </ul>

          {hwpWithoutPdf && (
            <p className="flex items-start gap-2 text-warning" data-testid="hwp-guide">
              <TriangleAlert aria-hidden className="mt-1 size-5 shrink-0" />
              hwp 파일은 학생 기기에서 바로 열리지 않을 수 있습니다. pdf로 저장한 파일도 함께 올려 주세요.
            </p>
          )}

          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            data-testid="drop-zone"
            className={`flex flex-col items-center gap-2 rounded border-2 border-dashed p-4 text-center ${dragging ? "border-accent bg-accent-soft" : "border-line-strong"}`}
          >
            <Upload aria-hidden className="size-6" />
            <p>파일을 여기로 끌어다 놓거나 아래 버튼으로 고르세요. (pdf·docx·xlsx·hwp·hwpx, 파일 하나 50MB까지)</p>
            <label className={`${BTN} cursor-pointer ${disabled ? "pointer-events-none opacity-60" : ""}`}>
              파일 고르기
              <input
                key={pickerKey}
                type="file"
                multiple
                accept={DOCUMENT_ACCEPT}
                disabled={disabled}
                aria-label="첨부 파일 고르기"
                className="sr-only"
                onChange={(event) => {
                  const picked = [...(event.target.files ?? [])];
                  setPickerKey((k) => k + 1); // 같은 파일을 다시 고를 수 있게 비운다
                  void addFiles(picked);
                }}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <fieldset disabled={disabled} className="contents">
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                <span className={LABEL}>링크 붙이기 (구글 문서·시트·슬라이드, 유튜브, Vimeo)</span>
                <input
                  type="url"
                  value={linkText}
                  onChange={(event) => setLinkText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault(); // 안쪽 입력의 Enter가 자료 저장 폼을 제출하지 않게 한다
                      void addLink();
                    }
                  }}
                  placeholder="https://"
                  className={INPUT}
                />
              </label>
              <button type="button" onClick={() => void addLink()} disabled={linkText.trim() === ""} className={BTN}>
                링크 붙이기
              </button>
            </fieldset>
          </div>
          <p className="text-fg-muted">구글 문서는 공유 설정이 「링크가 있는 모든 사용자」여야 학생이 볼 수 있습니다. 붙일 때 공개 여부를 확인해 알려 드립니다.</p>
        </section>

        <p role="alert" data-testid="editor-error" className={error ? "text-danger" : "sr-only"}>
          {error}
        </p>

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={disabled || category === null || title.trim() === ""} className={BTN_PRIMARY}>
            저장
          </button>
          <button type="button" disabled={busy || !hydrated} onClick={onCancel} className={BTN}>
            {dirty ? "저장하지 않고 닫기" : "닫기"}
          </button>
        </div>
      </form>
    </section>
  );
}
