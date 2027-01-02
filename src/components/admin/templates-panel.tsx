"use client";

import { Archive, ArchiveRestore, ClipboardList, Copy, Eye, EyeOff, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { GuardedLink } from "@/components/shell/guarded-link";
import { SteadyInput } from "@/components/steady-input";
import { deleteRequest, getJson, patchJson, postEmpty, postJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { TemplateDetail, TemplateSummary } from "@/modules/sheets/templates";
import type { SheetMode, TemplateSchema } from "@/modules/sheets/types";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./students-panel";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, SELECT, TD, TH } from "./ui";

// 수행평가·포트폴리오 템플릿 목록(이슈 106, ADR 0022). 서버가 보관분까지 처음 한 번 내려주고 이후에는 API 응답으로 갱신한다.
// 목록에서 새로 만들면 첫 열이 하나 있는 시작 문서로 만들고 편집기로 보낸다. 보관함의 템플릿은 학생에게 보이지 않지만 기록은 그대로이며 복원할 수 있다(결정 K).

type Props = { course: CourseHeader; initialTemplates: TemplateSummary[] };
type View = "active" | "archived";

const MODE_LABEL: Record<SheetMode, string> = { assessment: "수행평가", portfolio: "포트폴리오" };

/** 새 템플릿의 시작 문서: 열 하나. 수행평가는 5행 고정, 포트폴리오는 가변 행(포트폴리오는 가변 행만 된다). */
function starterSchema(mode: SheetMode): TemplateSchema {
  const columns: TemplateSchema["columns"] = [{ key: "c1", label: "내용", type: "long_text" }];
  return mode === "assessment"
    ? { version: 1, mode, layout: "rows", rowMode: "fixed", rowCount: 5, columns }
    : { version: 1, mode, layout: "rows", rowMode: "growable", columns };
}

function statusText(t: TemplateSummary): string {
  if (t.archivedAt) return "보관됨";
  if (t.observation) return t.published ? "게시됨(학생에게는 보이지 않음)" : "비공개(관찰기록 표)";
  return t.published ? "학생에게 게시 중" : "비공개";
}

export function TemplatesPanel({ course, initialTemplates }: Props) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [templates, setTemplates] = useState(initialTemplates);
  const [view, setView] = useState<View>("active");
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<TemplateSummary | null>(null);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newMode, setNewMode] = useState<SheetMode>("assessment");

  const base = `/api/admin/courses/${course.id}/templates`;
  const readOnly = course.readOnly;
  const disabled = readOnly || busy || !hydrated;
  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  const reload = useCallback(async () => {
    const result = await getJson<{ templates: TemplateSummary[] }>(`${base}?archived=include`);
    if (result.ok) setTemplates(result.data.templates);
  }, [base]);

  const shown = templates.filter((t) => (view === "archived") === (t.archivedAt !== null));
  const archivedCount = templates.filter((t) => t.archivedAt !== null).length;

  const create = async () => {
    setBusy(true);
    const result = await postJson<{ template: TemplateDetail }>(base, { title: newTitle, schema: starterSchema(newMode) });
    if (!result.ok) {
      setBusy(false);
      return fail(result.message ?? "만들지 못했습니다. 다시 시도해 주세요.");
    }
    router.push(`${base.replace("/api", "")}/${result.data.template.id}`);
  };

  const change = async (t: TemplateSummary, body: { published?: boolean; archived?: boolean }, done: string) => {
    setBusy(true);
    const result = await patchJson(`${base}/${t.id}`, body);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "바꾸지 못했습니다. 다시 시도해 주세요.");
    await reload();
    ok(done);
  };

  const duplicate = async (t: TemplateSummary) => {
    setBusy(true);
    const result = await postEmpty<{ template: TemplateDetail }>(`${base}/${t.id}/duplicate`);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "복제하지 못했습니다. 다시 시도해 주세요.");
    await reload();
    ok(`「${result.data.template.title}」을 만들었습니다. 비공개로 시작합니다.`);
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const target = deleting;
    setBusy(true);
    const result = await deleteRequest(`${base}/${target.id}`);
    setBusy(false);
    setDeleting(null);
    if (!result.ok) {
      return fail(result.code === "has_entries" ? `「${target.title}」에는 학생 기록이 있어 지울 수 없습니다. 「보관」하면 학생 화면에서만 숨기고 기록은 그대로 둡니다.` : (result.message ?? "지우지 못했습니다. 다시 시도해 주세요."));
    }
    await reload();
    ok(`「${target.title}」을 지웠습니다.`);
  };

  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{courseLabel(course)} 수행평가·포트폴리오 템플릿</h1>
      <p className="mt-1 text-fg-muted">
        {course.year}학년도 · 사용 중 {templates.length - archivedCount}개 · 보관함 {archivedCount}개
      </p>

      {readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 템플릿을 볼 수만 있고 고치거나 만들 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <div className="mt-4 flex flex-wrap items-center gap-2" role="tablist" aria-label="보기">
        {(["active", "archived"] as const).map((v) => (
          <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`${BTN} ${view === v ? "bg-accent-soft font-semibold" : ""}`}>
            {v === "active" ? `사용 중 ${templates.length - archivedCount}` : `보관함 ${archivedCount}`}
          </button>
        ))}
        <button type="button" disabled={disabled || creating} onClick={() => setCreating(true)} className={`${BTN_PRIMARY} ml-auto`}>
          <Plus aria-hidden className="size-5" />
          새로 만들기
        </button>
      </div>

      {creating && (
        <form
          aria-label="새 템플릿"
          className={`${CARD} mt-4 flex flex-wrap items-end gap-4`}
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <label className="flex min-w-64 flex-1 flex-col gap-1">
            <span className={LABEL}>제목</span>
            <SteadyInput aria-label="새 템플릿 제목" value={newTitle} maxLength={100} onChange={setNewTitle} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>종류</span>
            <select aria-label="새 템플릿 종류" value={newMode} onChange={(e) => setNewMode(e.target.value as SheetMode)} className={SELECT}>
              <option value="assessment">수행평가(제출 있음)</option>
              <option value="portfolio">포트폴리오(제출 없이 누적)</option>
            </select>
          </label>
          <button type="submit" disabled={busy || newTitle.trim() === ""} className={BTN_PRIMARY}>
            만들고 편집하기
          </button>
          <button type="button" disabled={busy} onClick={() => setCreating(false)} className={BTN}>
            취소
          </button>
        </form>
      )}

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">{view === "archived" ? "보관함" : "사용 중인 템플릿"}</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>제목</th>
              <th scope="col" className={TH}>종류</th>
              <th scope="col" className={TH}>상태</th>
              <th scope="col" className={TH}>학생 기록</th>
              <th scope="col" className={TH}>고친 날</th>
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={6} className={`${TD} text-fg-muted`}>
                  {view === "archived" ? "보관한 템플릿이 없습니다." : "아직 템플릿이 없습니다. 「새로 만들기」로 첫 표를 만들어 보세요."}
                </td>
              </tr>
            )}
            {shown.map((t) => (
              <tr key={t.id} data-testid="template-row">
                <td className={`${TD} font-semibold`}>{t.title}</td>
                <td className={TD}>
                  {MODE_LABEL[t.mode]} · 열 {t.columnCount} · 버전 {t.version}
                </td>
                <td className={TD} data-testid="template-state">
                  {statusText(t)}
                </td>
                <td className={TD}>{t.entryCount}건</td>
                <td className={TD}>{formatSeoulDateTime(t.updatedAt)}</td>
                <td className={TD}>
                  <div className="flex flex-wrap gap-2">
                    <GuardedLink href={`/admin/courses/${course.id}/templates/${t.id}`} className={BTN} aria-label={`${t.title} ${readOnly ? "보기" : "편집"}`}>
                      <Pencil aria-hidden className="size-5" />
                      {readOnly ? "보기" : "편집"}
                    </GuardedLink>
                    <GuardedLink href={`/admin/courses/${course.id}/templates/${t.id}/entries`} className={BTN} aria-label={`${t.title} 학생 기록`}>
                      <ClipboardList aria-hidden className="size-5" />
                      학생 기록
                    </GuardedLink>
                    {!t.archivedAt && (
                      <button type="button" disabled={disabled} onClick={() => void change(t, { published: !t.published }, t.published ? `「${t.title}」의 게시를 취소했습니다. 기록은 그대로입니다.` : `「${t.title}」을 게시했습니다.`)} className={BTN} aria-label={`${t.title} ${t.published ? "게시 취소" : "게시"}`}>
                        {t.published ? <EyeOff aria-hidden className="size-5" /> : <Eye aria-hidden className="size-5" />}
                        {t.published ? "게시 취소" : "게시"}
                      </button>
                    )}
                    <button type="button" disabled={disabled} onClick={() => void change(t, { archived: !t.archivedAt }, t.archivedAt ? `「${t.title}」을 복원했습니다.` : `「${t.title}」을 보관했습니다. 학생 화면에서만 숨겨지고 기록·채점·내보내기는 그대로입니다.`)} className={BTN} aria-label={`${t.title} ${t.archivedAt ? "복원" : "보관"}`}>
                      {t.archivedAt ? <ArchiveRestore aria-hidden className="size-5" /> : <Archive aria-hidden className="size-5" />}
                      {t.archivedAt ? "복원" : "보관"}
                    </button>
                    <button type="button" disabled={disabled} onClick={() => void duplicate(t)} className={BTN} aria-label={`${t.title} 복제`}>
                      <Copy aria-hidden className="size-5" />
                      복제
                    </button>
                    <button type="button" disabled={disabled} onClick={() => setDeleting(t)} className={BTN} aria-label={`${t.title} 삭제`}>
                      <Trash2 aria-hidden className="size-5" />
                      삭제
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-head font-normal text-fg-muted">새 템플릿과 복제본은 비공개로 시작합니다. 보관하거나 게시를 취소하면 학생 화면에서만 숨겨지고 학생이 쓴 기록은 그대로 남습니다.</p>

      <ConfirmDialog open={deleting !== null} title={`「${deleting?.title}」을 지울까요?`} confirmLabel="지우기" danger pending={busy} confirmDisabled={(deleting?.entryCount ?? 0) > 0} onConfirm={confirmDelete} onCancel={() => setDeleting(null)}>
        {deleting && deleting.entryCount > 0 ? (
          <>
            <p>학생 기록이 {deleting.entryCount}건 있어 지울 수 없습니다. 보관하면 학생 화면에서만 숨기고 기록·채점·내보내기는 그대로입니다.</p>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const target = deleting;
                setDeleting(null);
                void change(target, { archived: true }, `「${target.title}」을 보관했습니다. 학생 화면에서만 숨겨지고 기록·채점·내보내기는 그대로입니다.`);
              }}
              className={BTN}
            >
              <Archive aria-hidden className="size-5" />
              보관하기
            </button>
          </>
        ) : (
          <p>템플릿이 지워지고 되돌릴 수 없습니다.</p>
        )}
      </ConfirmDialog>
    </>
  );
}
