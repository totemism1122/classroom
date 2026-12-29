"use client";

import { Archive, ArchiveRestore, ClipboardList, Copy, Eye, EyeOff, Plus, Save, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { isObservationSheet } from "@/modules/sheets/cells";
import { DeadlineCard } from "./deadline-card";
import { GuardedLink } from "@/components/shell/guarded-link";
import { deleteRequest, patchJson, postEmpty } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { checkEditorState, groupIssues, isDirty, newColumnDraft, presetRowCount, presetsAllowed, presetsLoss, schemaKeys, toEditorState, buildSchema, type ColumnDraft, type EditorState } from "@/modules/sheets/draft";
import { LIMITS, type RowMode, type SheetMode } from "@/modules/sheets/types";
import type { TemplateDetail } from "@/modules/sheets/templates";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./students-panel";
import { PresetProblemDialog } from "./preset-problem-dialog";
import { TemplateColumnCard, type PresetSummary } from "./template-column-card";
import { TemplatePreview } from "./template-preview";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, SELECT } from "./ui";

// 템플릿 편집기(이슈 106, ADR 0022). 열·유형·옵션·필수·교사 전용·너비·순서, 행 모드, mode, 미리보기, 저장(버전 증가)·게시·보관·복제·삭제.
// 문서 검증은 서버와 같은 parseTemplateSchema·mergeTemplateSchema를 브라우저에서도 돌려 오류를 해당 열 옆에 바로 보인다(저장 버튼은 오류가 있으면 꺼진다). 서버가 최종 판정한다.
// 학생 기록이 있으면(결정 E·F) mode 변경·행 수 감소·가변→고정은 막고 '템플릿을 복제해 새로 만드세요'로 안내한다. 삭제는 기록이 있으면 409라 보관을 권한다(결정 K).

const LEAVE_MESSAGE = "저장하지 않은 템플릿 변경이 사라집니다. 떠날까요?";

type Props = { course: CourseHeader; initial: TemplateDetail; /** 저장된 지정 문항의 요약(문항 id → 요약, 지워진 문항은 null) */ presetSummaries: Record<string, PresetSummary> };

export function TemplateEditor({ course, initial, presetSummaries }: Props) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [saved, setSaved] = useState(initial);
  const [state, setState] = useState<EditorState>(() => toEditorState(initial.title, initial.schema));
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [summaries, setSummaries] = useState(presetSummaries);
  const [picking, setPicking] = useState<{ index: number; rowId: string } | null>(null);

  const base = `/api/admin/courses/${course.id}/templates/${saved.id}`;
  const listHref = `/admin/courses/${course.id}/templates`;
  const hasEntries = saved.entryCount > 0;
  const archived = saved.archivedAt !== null;
  const disabled = course.readOnly || busy || !hydrated;
  const dirty = isDirty(state, saved.title, saved.schema);
  useLeaveGuard(dirty ? LEAVE_MESSAGE : null);

  const issues = useMemo(() => checkEditorState(state, saved.schema, hasEntries), [state, saved.schema, hasEntries]);
  const { byColumn, general } = useMemo(() => groupIssues(issues, state.columns.length), [issues, state.columns.length]);
  const titleOk = state.title.trim() !== "";
  // 학생 열이 하나도 없는 표(관찰기록 표, 결정 H). 판정은 isObservationSheet와 같다(숨긴 열은 편집 상태에 없다).
  // 행별 문항 지정은 행 수가 정해진 수행평가에서만 쓴다(사용자 결정 T).
  const presetLoss = hasEntries ? null : presetsLoss(state);
  const presetRows = presetsAllowed(state) ? presetRowCount(state.rowCount) : null;
  const observation = state.columns.length > 0 && state.columns.every((c) => c.teacherOnly);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });
  const patchState = (patch: Partial<EditorState>) => setState((s) => ({ ...s, ...patch }));
  const patchColumn = (index: number, patch: Partial<ColumnDraft>) => setState((s) => ({ ...s, columns: s.columns.map((c, i) => (i === index ? { ...c, ...patch } : c)) }));
  const move = (index: number, delta: -1 | 1) =>
    setState((s) => {
      const columns = [...s.columns];
      [columns[index], columns[index + delta]] = [columns[index + delta], columns[index]];
      return { ...s, columns };
    });
  const addColumn = () => setState((s) => ({ ...s, columns: [...s.columns, newColumnDraft([...schemaKeys(saved.schema), ...s.columns.map((c) => c.key)])] }));
  const removeColumn = (index: number) => setState((s) => ({ ...s, columns: s.columns.filter((_, i) => i !== index) }));
  const changeMode = (mode: SheetMode) => patchState({ mode, ...(mode === "portfolio" ? { rowMode: "growable" as const } : {}) });

  const apply = (template: TemplateDetail, keepEdits = false) => {
    setSaved(template);
    if (!keepEdits) setState(toEditorState(template.title, template.schema));
  };

  const save = async () => {
    setBusy(true);
    const result = await patchJson<{ template: TemplateDetail }>(base, { title: state.title, schema: buildSchema(state, saved.schema) });
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "저장하지 못했습니다. 다시 시도해 주세요.");
    apply(result.data.template);
    ok(`저장했습니다. 버전 ${result.data.template.version}`);
  };

  const patchFlags = async (body: { published?: boolean; archived?: boolean; dueAt?: string | null }, done: string) => {
    setBusy(true);
    const result = await patchJson<{ template: TemplateDetail }>(base, body);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "바꾸지 못했습니다. 다시 시도해 주세요.");
    apply(result.data.template, true);
    ok(done);
  };

  const duplicate = async () => {
    if (dirty && !window.confirm(LEAVE_MESSAGE)) return;
    setBusy(true);
    const result = await postEmpty<{ template: TemplateDetail }>(`${base}/duplicate`);
    if (!result.ok) {
      setBusy(false);
      return fail(result.message ?? "복제하지 못했습니다. 다시 시도해 주세요.");
    }
    setState(toEditorState(saved.title, saved.schema)); // 떠나기 경고가 다시 묻지 않게 변경을 접는다
    router.push(`${listHref}/${result.data.template.id}`);
  };

  const confirmDelete = async () => {
    setBusy(true);
    const result = await deleteRequest(base);
    setBusy(false);
    setDeleting(false);
    if (!result.ok) return fail(result.code === "has_entries" ? "학생 기록이 있는 템플릿은 지울 수 없습니다. 「보관」하면 학생 화면에서만 숨기고 기록은 그대로 둡니다." : (result.message ?? "지우지 못했습니다. 다시 시도해 주세요."));
    setState(toEditorState(saved.title, saved.schema));
    router.push(listHref);
  };

  return (
    <>
      <p>
        <GuardedLink href={listHref} className="inline-flex min-h-touch items-center text-accent underline">
          {courseLabel(course)} 템플릿 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{saved.title}</h1>
      <p className="mt-1">
        <GuardedLink href={`${listHref}/${saved.id}/entries`} className="inline-flex min-h-touch items-center gap-2 text-accent underline">
          <ClipboardList aria-hidden className="size-5" />
          학생 기록 보기·채점 ({saved.entryCount}건)
        </GuardedLink>
      </p>
      <p className="mt-1 text-fg-muted" data-testid="template-status">
        {saved.mode === "assessment" ? "수행평가" : "포트폴리오"} · 저장된 버전 {saved.version} · {archived ? "보관됨" : saved.published ? "학생에게 게시 중" : "비공개"} · 학생 기록 {saved.entryCount}건 · {formatSeoulDateTime(saved.updatedAt)}
      </p>

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 템플릿을 볼 수만 있고 고칠 수 없습니다.
        </p>
      )}
      {hasEntries && (
        <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
          학생 기록이 {saved.entryCount}건 있습니다. 수행평가/포트폴리오 종류 변경, 행 수 줄이기, 가변 행에서 고정 행으로 바꾸기는 학생 기록이 사라질 수 있어 할 수 없습니다. 그런 변경이 필요하면 「복제」로 새 템플릿을 만드세요. 열을 삭제하면 숨김 처리되어 기록은 보존됩니다.
        </p>
      )}
      {observation && (
        <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
          교사 전용 열만 있는 관찰기록 표입니다. 학생에게는 보이지 않습니다.
        </p>
      )}

      <PanelMessage message={message} />

      {saved.mode === "assessment" && !isObservationSheet(saved.schema) && (
        <DeadlineCard key={saved.dueAt ?? "none"} dueAt={saved.dueAt} disabled={disabled || dirty} onSave={(dueAt, done) => void patchFlags({ dueAt }, done)} />
      )}

      <section className={`${CARD} mt-4`} aria-label="기본 설정">
        <div className="flex flex-wrap items-end gap-4">
          <label className="flex min-w-64 flex-1 flex-col gap-1">
            <span className={LABEL}>제목</span>
            <input aria-label="제목" value={state.title} maxLength={100} disabled={disabled} onChange={(e) => patchState({ title: e.target.value })} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>종류</span>
            <select aria-label="종류" value={state.mode} disabled={disabled || hasEntries} onChange={(e) => changeMode(e.target.value as SheetMode)} className={SELECT}>
              <option value="assessment">수행평가(제출 있음)</option>
              <option value="portfolio">포트폴리오(제출 없이 누적)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className={LABEL}>행</span>
            <select aria-label="행 방식" value={state.rowMode} disabled={disabled || state.mode === "portfolio"} onChange={(e) => patchState({ rowMode: e.target.value as RowMode })} className={SELECT}>
              <option value="fixed">고정 행</option>
              <option value="growable">가변 행(학생이 늘림)</option>
            </select>
          </label>
          {state.rowMode === "fixed" && (
            <label className="flex w-28 flex-col gap-1">
              <span className={LABEL}>행 수</span>
              <input aria-label="행 수" inputMode="numeric" value={state.rowCount} disabled={disabled} onChange={(e) => patchState({ rowCount: e.target.value })} className={INPUT} />
            </label>
          )}
        </div>
        {state.mode === "assessment" && !observation && (
          <label className="mt-3 flex flex-col gap-1">
            <span className={LABEL}>제출 확인 문구(선택, {LIMITS.submitMessageLength}자, {LIMITS.submitMessageLines}줄까지)</span>
            <textarea aria-label="제출 확인 문구" rows={2} value={state.submitMessage} maxLength={LIMITS.submitMessageLength} disabled={disabled} onChange={(e) => patchState({ submitMessage: e.target.value })} className={INPUT} />
            <span className="text-head font-normal text-fg-muted">학생이 「제출」을 누르면 확인창 맨 위에 보입니다. 다시 고칠 수 없다는 안내는 늘 함께 보입니다. 표를 열어 둔 학생에게는 다시 연 뒤부터 바뀐 문구가 보입니다.</span>
          </label>
        )}
        {!titleOk && <p className="mt-2 text-danger">제목을 적어 주세요.</p>}
        <p className="mt-2 text-head font-normal text-fg-muted">
          고정 행은 1~{LIMITS.rowCount}행을 미리 정하고, 가변 행은 학생이 행을 추가합니다. 포트폴리오는 가변 행만 쓸 수 있습니다.
        </p>
        {presetLoss && (
          <p role="status" data-testid="preset-loss" className="mt-2 rounded border border-warning bg-bg-subtle p-3">
            {presetLoss.message}
          </p>
        )}
        {general.length > 0 && (
          <ul role="alert" data-testid="general-errors" className="mt-2 list-disc pl-5 text-danger">
            {general.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-6" aria-label="열">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">열 ({state.columns.length})</h2>
          <button type="button" disabled={disabled || state.columns.length >= LIMITS.columns} onClick={addColumn} className={BTN}>
            <Plus aria-hidden className="size-5" />
            열 추가
          </button>
        </div>
        {state.columns.length === 0 && <p className="mt-2 rounded border border-line bg-bg-subtle p-3 text-fg-muted">열이 없습니다. 「열 추가」로 첫 열을 만드세요.</p>}
        <ul className="mt-2 flex flex-col gap-3">
          {state.columns.map((column, index) => (
            <TemplateColumnCard
              key={column.key}
              index={index}
              count={state.columns.length}
              column={column}
              mode={state.mode}
              locked={hasEntries}
              disabled={disabled}
              errors={byColumn.get(index) ?? []}
              presetRows={presetRows}
              summaries={summaries}
              onPickPreset={(rowId) => setPicking({ index, rowId })}
              onChange={(patch) => patchColumn(index, patch)}
              onMove={(delta) => move(index, delta)}
              onRemove={() => removeColumn(index)}
            />
          ))}
        </ul>
      </section>

      {picking && state.columns[picking.index] && (
        <PresetProblemDialog
          courseId={course.id}
          title={`${picking.rowId.slice(1)}번째 행에 지정할 문항`}
          onClose={() => setPicking(null)}
          onPick={(problem) => {
            setSummaries((current) => ({ ...current, [problem.id]: { summary: problem.summary, published: problem.published } }));
            patchColumn(picking.index, { presets: { ...state.columns[picking.index].presets, [picking.rowId]: problem.id } });
            setPicking(null);
          }}
        />
      )}

      <TemplatePreview state={state} />

      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <button type="button" disabled={disabled || !dirty || issues.length > 0 || !titleOk} onClick={() => void save()} className={BTN_PRIMARY}>
          <Save aria-hidden className="size-5" />
          저장
        </button>
        {dirty && <span className="text-fg-muted">저장하지 않은 변경이 있습니다.{issues.length > 0 && " 오류를 고치면 저장할 수 있습니다."}</span>}
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled || dirty || archived}
          onClick={() => void patchFlags({ published: !saved.published }, saved.published ? "게시를 취소했습니다. 학생 화면에서 숨겨졌고 기록은 그대로입니다." : observation ? "게시했습니다. 관찰기록 표는 학생에게 보이지 않습니다." : "학생에게 게시했습니다.")}
          className={BTN}
        >
          {saved.published ? <EyeOff aria-hidden className="size-5" /> : <Eye aria-hidden className="size-5" />}
          {saved.published ? "게시 취소" : "게시"}
        </button>
        <button type="button" disabled={disabled || dirty} onClick={() => void patchFlags({ archived: !archived }, archived ? "보관함에서 복원했습니다." : "보관했습니다. 학생 화면에서만 숨겨지고 기록·채점·내보내기는 그대로입니다.")} className={BTN}>
          {archived ? <ArchiveRestore aria-hidden className="size-5" /> : <Archive aria-hidden className="size-5" />}
          {archived ? "복원" : "보관"}
        </button>
        <button type="button" disabled={disabled} onClick={() => void duplicate()} className={BTN}>
          <Copy aria-hidden className="size-5" />
          복제
        </button>
        <button type="button" disabled={disabled} onClick={() => setDeleting(true)} className={BTN}>
          <Trash2 aria-hidden className="size-5" />
          삭제
        </button>
      </div>
      {dirty && <p className="mt-2 text-head font-normal text-fg-muted">게시·보관은 저장한 뒤에 바꿀 수 있습니다.</p>}
      {archived && <p className="mt-2 text-head font-normal text-fg-muted">보관된 템플릿은 학생에게 보이지 않습니다. 게시하려면 먼저 복원하세요.</p>}

      <ConfirmDialog open={deleting} title={`「${saved.title}」을 지울까요?`} confirmLabel="지우기" danger pending={busy} confirmDisabled={hasEntries} onConfirm={confirmDelete} onCancel={() => setDeleting(false)}>
        {hasEntries ? (
          <>
            <p>학생 기록이 {saved.entryCount}건 있어 지울 수 없습니다. 보관하면 학생 화면에서만 숨기고 기록·채점·내보내기는 그대로입니다.</p>
            <button
              type="button"
              disabled={busy || dirty || archived}
              onClick={() => {
                setDeleting(false);
                void patchFlags({ archived: true }, "보관했습니다. 학생 화면에서만 숨겨지고 기록·채점·내보내기는 그대로입니다.");
              }}
              className={BTN}
            >
              <Archive aria-hidden className="size-5" />
              보관하기
            </button>
            {dirty && <p className="text-fg-muted">저장한 뒤 보관할 수 있습니다.</p>}
          </>
        ) : (
          <p>템플릿이 지워지고 되돌릴 수 없습니다.</p>
        )}
      </ConfirmDialog>
    </>
  );
}
