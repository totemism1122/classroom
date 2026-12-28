"use client";

import { Eye, EyeOff, Monitor, Pencil, Pin, PinOff, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useState } from "react";
import { deleteRequest, getJson, patchJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { CATEGORY_LABELS } from "@/lib/material-kinds";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { FileView, MaterialDetail, MaterialSummary } from "@/modules/materials/service";
import { ConfirmDialog } from "./confirm-dialog";
import { MaterialEditor } from "./material-editor";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { BTN, BTN_PRIMARY, TD, TH } from "./ui";
import type { CourseHeader } from "./students-panel";

// 수업자료 게시판의 교사 화면(이슈 #49, ADR 0018). 서버가 내 강좌의 자료 목록을 처음 한 번 내려주고, 이후에는 API 응답으로 이 상태를 갱신한다.
// 목록은 본문 없이 요약만 가지고, 수정을 열 때 한 건(본문 포함)을 따로 읽는다.
// 읽기 전용 학년도에서는 쓰기 버튼을 끄고 안내한다(서버도 409).

type Props = { course: CourseHeader; initialMaterials: MaterialSummary[] };
type Editing = { kind: "new" } | { kind: "edit"; material: MaterialDetail } | null;

const LEAVE_MESSAGE = "저장하지 않은 자료 내용이 사라집니다. 떠날까요?";
const KIND_SHORT: Record<FileView["kind"], string> = { pdf: "PDF", hwp: "hwp", docx: "docx", xlsx: "xlsx", video_link: "영상", gdoc_link: "구글 문서", video: "영상", other: "기타" };

/** 목록 한 줄에 보이는 첨부 요약과 주의할 점(공개 안 된 구글 문서, 변환 상태). */
function summarize(files: FileView[]): { text: string; warnings: string[] } {
  const counts = new Map<string, number>();
  for (const file of files) counts.set(KIND_SHORT[file.kind], (counts.get(KIND_SHORT[file.kind]) ?? 0) + 1);
  const warnings: string[] = [];
  const unreachable = files.filter((f) => f.kind === "gdoc_link" && f.linkPublic !== true).length;
  if (unreachable > 0) warnings.push(`공개 여부를 확인해야 하는 구글 문서 ${unreachable}개`);
  const converting = files.filter((f) => f.blob?.status === "queued").length;
  if (converting > 0) warnings.push(`pdf 변환 중 ${converting}개`);
  const failed = files.filter((f) => f.blob?.status === "failed").length;
  if (failed > 0) warnings.push(`변환 실패 ${failed}개(원본만 제공)`);
  return { text: counts.size === 0 ? "없음" : [...counts].map(([kind, n]) => `${kind} ${n}`).join(" · "), warnings };
}

export function MaterialsPanel({ course, initialMaterials }: Props) {
  const [materials, setMaterials] = useState(initialMaterials);
  const [editing, setEditing] = useState<Editing>(null);
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<MaterialSummary | null>(null);
  const hydrated = useHydrated(); // 서버 렌더된 버튼은 하이드레이션이 끝나야 누를 수 있다(이슈 #42)

  const base = `/api/admin/courses/${course.id}/materials`;
  const label = courseLabel(course);
  const readOnly = course.readOnly;
  useLeaveGuard(editing && dirty ? LEAVE_MESSAGE : null);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  const reload = useCallback(async () => {
    const result = await getJson<{ materials: MaterialSummary[] }>(base);
    if (result.ok) setMaterials(result.data.materials);
  }, [base]);

  /** 저장하지 않은 내용이 있으면 버릴지 묻는다. 버려도 되면 true. */
  const confirmDiscard = () => !(editing && dirty) || window.confirm(LEAVE_MESSAGE);

  const openNew = () => {
    if (!confirmDiscard()) return;
    setMessage(null);
    setDirty(false);
    setEditing({ kind: "new" });
  };

  const openEdit = async (material: MaterialSummary) => {
    if (!confirmDiscard()) return;
    setMessage(null);
    setBusy(true);
    const result = await getJson<{ material: MaterialDetail }>(`${base}/${material.id}`);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "자료를 불러오지 못했습니다. 다시 시도해 주세요.");
    setDirty(false);
    setEditing({ kind: "edit", material: result.data.material });
  };

  const closeEditor = () => {
    if (!confirmDiscard()) return;
    setDirty(false);
    setEditing(null);
  };

  const toggle = async (material: MaterialSummary, field: "published" | "pinned") => {
    setBusy(true);
    const result = await patchJson<{ material: MaterialDetail }>(`${base}/${material.id}`, { [field]: !material[field] });
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "바꾸지 못했습니다. 다시 시도해 주세요.");
    await reload();
    if (field === "published") ok(result.data.material.published ? `「${material.title}」을 학생에게 공개했습니다.` : `「${material.title}」을 비공개로 바꿨습니다.`);
    else ok(result.data.material.pinned ? `「${material.title}」을 맨 위에 고정했습니다.` : `「${material.title}」의 고정을 풀었습니다.`);
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusy(true);
    const result = await deleteRequest(`${base}/${deleting.id}`);
    setBusy(false);
    const title = deleting.title;
    setDeleting(null);
    if (!result.ok) return fail(result.message ?? "지우지 못했습니다. 다시 시도해 주세요.");
    if (editing?.kind === "edit" && editing.material.id === deleting.id) {
      setDirty(false);
      setEditing(null);
    }
    await reload();
    ok(`「${title}」을 지웠습니다.`);
  };

  const publishedCount = materials.filter((m) => m.published).length;

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{label} 자료</h1>
      <p className="mt-1 text-fg-muted">
        {course.year}학년도 · 자료 {materials.length}개 · 공개 {publishedCount}개
      </p>

      {readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 자료를 볼 수만 있고 고치거나 올릴 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <div className="mt-4">
        <button type="button" disabled={readOnly || busy || !hydrated || editing?.kind === "new"} onClick={openNew} className={BTN_PRIMARY}>
          <Plus aria-hidden className="size-5" />새 자료
        </button>
      </div>

      {editing && (
        <MaterialEditor
          key={editing.kind === "new" ? "new" : editing.material.id}
          courseId={course.id}
          readOnly={readOnly}
          initial={editing.kind === "edit" ? editing.material : null}
          onChanged={reload}
          onDirty={setDirty}
          onDone={(text) => {
            setDirty(false);
            setEditing(null);
            ok(text);
          }}
          onCancel={closeEditor}
        />
      )}

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">{label} 자료 목록</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>제목</th>
              <th scope="col" className={TH}>분류</th>
              <th scope="col" className={TH}>상태</th>
              <th scope="col" className={TH}>첨부</th>
              <th scope="col" className={TH}>고친 날</th>
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {materials.length === 0 && (
              <tr>
                <td colSpan={6} className={`${TD} text-fg-muted`}>
                  아직 자료가 없습니다. 「새 자료」로 첫 글을 올려 보세요.
                </td>
              </tr>
            )}
            {materials.map((material) => {
              const files = summarize(material.files);
              return (
                <tr key={material.id} data-testid="material-row">
                  <td className={`${TD} font-semibold`}>
                    {material.pinned && <Pin aria-label="고정됨" className="mr-1 inline size-4 align-text-bottom text-accent" />}
                    {material.title}
                  </td>
                  <td className={TD} data-testid="material-category">{CATEGORY_LABELS[material.category]}</td>
                  <td className={TD}>{material.published ? "공개" : "비공개"}</td>
                  <td className={TD}>
                    <span data-testid="material-files">{files.text}</span>
                    {files.warnings.length > 0 && (
                      <p className="mt-1 flex items-start gap-1 text-warning">
                        <TriangleAlert aria-hidden className="mt-1 size-4 shrink-0" />
                        {files.warnings.join(" · ")}
                      </p>
                    )}
                  </td>
                  <td className={TD}>{formatSeoulDateTime(material.updatedAt)}</td>
                  <td className={TD}>
                    <div className="flex flex-wrap gap-2">
                      <GuardedLink href={`/admin/courses/${course.id}/materials/${material.id}`} className={BTN} aria-label={`${material.title} 미리보기`}>
                        <Monitor aria-hidden className="size-5" />
                        미리보기
                      </GuardedLink>
                      <button type="button" disabled={busy || !hydrated} onClick={() => void openEdit(material)} className={BTN} aria-label={`${material.title} 수정`}>
                        <Pencil aria-hidden className="size-5" />
                        {readOnly ? "보기" : "수정"}
                      </button>
                      <button type="button" disabled={busy || readOnly || !hydrated} onClick={() => void toggle(material, "published")} className={BTN} aria-label={`${material.title} ${material.published ? "비공개로 바꾸기" : "공개하기"}`}>
                        {material.published ? <EyeOff aria-hidden className="size-5" /> : <Eye aria-hidden className="size-5" />}
                        {material.published ? "비공개로" : "공개하기"}
                      </button>
                      <button type="button" disabled={busy || readOnly || !hydrated} onClick={() => void toggle(material, "pinned")} className={BTN} aria-label={`${material.title} ${material.pinned ? "고정 풀기" : "맨 위에 고정"}`}>
                        {material.pinned ? <PinOff aria-hidden className="size-5" /> : <Pin aria-hidden className="size-5" />}
                        {material.pinned ? "고정 풀기" : "고정"}
                      </button>
                      <button type="button" disabled={busy || readOnly || !hydrated} onClick={() => setDeleting(material)} className={BTN} aria-label={`${material.title} 지우기`}>
                        <Trash2 aria-hidden className="size-5" />
                        지우기
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-head font-normal text-fg-muted">새 자료와 복사한 자료는 비공개로 시작합니다. 공개하기 전에는 학생에게 글도 첨부도 보이지 않습니다.</p>

      <ConfirmDialog open={deleting !== null} title={`「${deleting?.title}」을 지울까요?`} confirmLabel="지우기" danger pending={busy} onConfirm={confirmDelete} onCancel={() => setDeleting(null)}>
        <p>글과 첨부가 모두 지워지고 되돌릴 수 없습니다. 다른 자료가 같은 파일을 쓰고 있으면 그 파일은 남습니다.</p>
        {deleting?.published && <p>지금 학생에게 공개된 글입니다.</p>}
      </ConfirmDialog>
    </>
  );
}
