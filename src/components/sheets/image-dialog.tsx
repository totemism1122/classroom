"use client";

import { Camera, ImagePlus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { attachmentUrl, deleteAttachment, OFFLINE_MESSAGE, preparePhoto, uploadAttachment, uploadPath } from "@/modules/sheets/client/attachments";
import type { EntryView } from "@/modules/sheets/entries";

// 사진 칸 창(ADR 0022 이슈 109): 올린 사진 미리보기·삭제, 촬영·고르기, 진행률·실패 이유.
// 올리기는 온라인일 때만이다(사진 바이트는 기기에 보관하지 않는다). 올린 사진은 일반 셀 변경(첨부 id)으로 보내 자동 저장이 맡고, 지우기도 셀 변경이다.
// 제출·채점되었거나 읽기 전용이면 보기만 한다.

type Props = {
  title: string;
  courseId: string;
  studentId: string;
  /** 서버에 있는 엔트리(미리보기 주소용, 없으면 null) */
  entryId: string | null;
  templateId: string;
  column: string;
  rowId: string;
  maxCount: number;
  ids: string[];
  /** 올리기·지우기를 할 수 있다 */
  editable: boolean;
  /** 보기만 하는 이유(editable이 아닐 때 보인다) */
  lockedNote: string | null;
  /** 올리기 직전: 대기 중인 변경을 먼저 저장하고 서버에 있는 엔트리 id(없으면 null)를 돌려준다 */
  prepare: () => Promise<string | null>;
  /** 엔트리가 없던 학생의 첫 사진이 엔트리를 만들었다(저장기의 기준을 바꾼다) */
  onEntryCreated: (entry: EntryView) => void;
  /** 올린 사진 id를 셀 값에 더한다. 저장할 수 없는 상태면 false */
  onAdd: (id: string) => boolean;
  onRemove: (id: string) => void;
  onClose: () => void;
};

const BTN = "inline-flex min-h-touch items-center justify-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";

function Thumb({ src, label, onRemove, removable }: { src: string; label: string; onRemove: () => void; removable: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <li data-testid="photo-item" className="flex w-28 flex-col gap-2">
      <a href={src} target="_blank" rel="noopener noreferrer" aria-label={`${label} 크게 보기`} className="flex size-28 items-center justify-center overflow-hidden rounded border border-line bg-bg-subtle text-center text-head font-normal text-fg-muted">
        {failed ? (
          "사진을 불러오지 못했습니다"
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- 서버가 인증해 주는 학생 사진이라 최적화 서버를 거치지 않는다
          <img src={src} alt={label} loading="lazy" onError={() => setFailed(true)} className="size-full object-cover" />
        )}
      </a>
      {removable && (
        <button type="button" onClick={onRemove} aria-label={`${label} 삭제`} className="inline-flex min-h-touch items-center justify-center gap-1 rounded border border-line-strong bg-bg px-2 hover:bg-accent-soft">
          <Trash2 aria-hidden className="size-4" />
          삭제
        </button>
      )}
    </li>
  );
}

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export function ImageDialog({ title, courseId, studentId, entryId, templateId, column, rowId, maxCount, ids, editable, lockedNote, prepare, onEntryCreated, onAdd, onRemove, onClose }: Props) {
  const sectionRef = useRef<HTMLElement>(null);
  // 열릴 때 창으로 초점을 옮기고 닫히면 연 버튼으로 돌려준다(긴 글 창과 같은 수준 이상: 초점은 창 안에 갇힌다).
  useEffect(() => {
    const opener = document.activeElement;
    sectionRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") return onClose();
    if (event.key !== "Tab" || !sectionRef.current) return;
    const items = Array.from(sectionRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const [first, last] = [items[0], items[items.length - 1]];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === sectionRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const cameraRef = useRef<HTMLInputElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<{ name: string; fraction: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const full = ids.length >= maxCount;

  async function upload(files: File[]) {
    setError(null);
    if (!navigator.onLine) return setError(OFFLINE_MESSAGE);
    let room = maxCount - ids.length;
    for (const file of files) {
      if (room <= 0) return setError(`사진은 이 칸에 ${maxCount}장까지 올릴 수 있습니다.`);
      const prepared = preparePhoto(file);
      if (!prepared.ok) {
        setError(`${file.name}: ${prepared.message}`);
        continue;
      }
      setBusy({ name: prepared.name, fraction: 0 });
      try {
        const existing = await prepare();
        const result = await uploadAttachment({
          path: uploadPath(courseId, existing ? { entryId: existing } : { templateId }),
          studentId,
          column,
          row: rowId,
          name: prepared.name,
          file,
          onProgress: (fraction) => setBusy({ name: prepared.name, fraction }),
        });
        if (result.kind === "error") return setError(result.message);
        if (result.entry) onEntryCreated(result.entry);
        if (!onAdd(result.attachment.id)) {
          const owner = existing ?? result.entry?.id;
          if (owner) await deleteAttachment(courseId, studentId, owner, result.attachment.id); // 셀에 붙이지 못한 업로드를 바로 치운다(안 되면 worker가 24시간 뒤 정리)
          return setError("지금은 저장할 수 없는 상태라 사진을 올리지 못했습니다.");
        }
        room--;
      } finally {
        setBusy(null);
      }
    }
  }

  const choose = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = ""; // 같은 사진을 다시 골라도 변경 이벤트가 나게 한다
    if (files.length > 0) void upload(files);
  };

  const canAdd = editable && !full && busy === null;
  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="사진 창 닫기" className="absolute inset-0 bg-fg/40" onClick={onClose} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-testid="photo-dialog" className="outline-none absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg">
        <h2 className="font-semibold">{title}</h2>
        <p className="text-head font-normal text-fg-muted">
          사진 {ids.length} / {maxCount}장 · JPEG·PNG·WebP, 한 장에 5MB까지
        </p>
        {!editable && lockedNote && <p role="status" className="rounded border border-line bg-bg-subtle p-3 text-fg-muted">{lockedNote}</p>}

        {ids.length > 0 && entryId !== null ? (
          <ul className="flex flex-wrap gap-3">
            {ids.map((id, i) => (
              <Thumb key={id} src={attachmentUrl(courseId, entryId, id)} label={`사진 ${i + 1}`} removable={editable && busy === null} onRemove={() => window.confirm("이 사진을 지울까요?") && onRemove(id)} />
            ))}
          </ul>
        ) : (
          <p className="text-fg-muted">아직 올린 사진이 없습니다.</p>
        )}

        {busy && (
          <div role="status" data-testid="photo-progress" className="flex flex-col gap-1">
            <p className="text-head font-normal">{busy.name} 올리는 중… {Math.round(busy.fraction * 100)}%</p>
            <progress value={busy.fraction} max={1} aria-label="업로드 진행률" className="h-2 w-full" />
          </div>
        )}
        {error && (
          <p role="alert" data-testid="photo-error" className="rounded border border-danger p-3 text-danger">
            {error}
          </p>
        )}

        {editable && (
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={!canAdd} onClick={() => cameraRef.current?.click()} className={BTN}>
              <Camera aria-hidden className="size-4" />
              사진 찍기
            </button>
            <button type="button" disabled={!canAdd} onClick={() => pickRef.current?.click()} className={BTN}>
              <ImagePlus aria-hidden className="size-4" />
              사진 고르기
            </button>
            {/* 두 입력은 눈에 보이는 버튼이 대신 연다(iPad는 capture가 있으면 카메라, 없으면 사진 보관함·촬영·파일 중 고르기) */}
            <input ref={cameraRef} type="file" accept="image/*" capture="environment" tabIndex={-1} aria-hidden="true" data-testid="photo-camera-input" onChange={choose} className="sr-only" />
            <input ref={pickRef} type="file" accept="image/*" multiple tabIndex={-1} aria-hidden="true" data-testid="photo-pick-input" onChange={choose} className="sr-only" />
          </div>
        )}
        {editable && full && <p className="text-head font-normal text-fg-muted">이 칸은 가득 찼습니다. 다른 사진을 올리려면 먼저 지워 주세요.</p>}

        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="inline-flex min-h-touch items-center justify-center rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover">
            완료
          </button>
        </div>
      </section>
    </div>
  );
}
