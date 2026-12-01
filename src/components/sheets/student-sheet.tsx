"use client";

import { Send } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { setSidebarOverride } from "@/lib/sidebar-state";
import { useHydrated } from "@/lib/use-hydrated";
import type { MissingRequired } from "@/modules/sheets/cells";
import { Autosaver, type SaveSnapshot } from "@/modules/sheets/client/autosave";
import { addRow, removeRow, setCell, type RowData } from "@/modules/sheets/client/changes";
import { confirmedOf, createHttpTransport, fetchMyEntries, submitEntry } from "@/modules/sheets/client/http";
import { browserPendingStore } from "@/modules/sheets/client/offline-store";
import { getPendingSync } from "@/modules/sheets/client/sync-singleton";
import type { EntryView } from "@/modules/sheets/entries";
import type { StudentTemplate } from "@/modules/sheets/templates";
import { LIMITS } from "@/modules/sheets/types";
import { LongTextDialog } from "./long-text-dialog";
import { SaveStatus } from "./save-status";
import { cellId, SheetGrid } from "./sheet-grid";
import { gridMaxHeight, placeActiveCell } from "./viewport";

// 학생 그리드 화면(이슈 108): 자동 저장·오프라인 보관·제출. 저장 규칙은 modules/sheets/client/autosave.ts에 있고 여기는 화면과 이어 주는 일만 한다.

type Props = { courseId: string; studentId: string; template: StudentTemplate; entry: EntryView };

const noopSubscribe = () => () => {};
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

const MODE_LABEL = { assessment: "수행평가", portfolio: "포트폴리오" } as const;

/** 고정 행은 r1…rN을 모두 보이고(값이 없는 행도), 가변 행은 엔트리의 행 순서 그대로다. */
function displayRows(template: StudentTemplate, rows: RowData[]): RowData[] {
  if (template.rowMode !== "fixed") return rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return Array.from({ length: template.rowCount ?? 0 }, (_, n) => byId.get(`r${n + 1}`) ?? { id: `r${n + 1}`, cells: {} });
}

const newRowId = () => crypto.randomUUID();

function lockedText(snapshot: SaveSnapshot): string {
  if (snapshot.entry.status === "submitted") return "제출했습니다. 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.";
  if (snapshot.entry.status === "graded") return "채점이 끝난 기록입니다. 고칠 수 없습니다.";
  return snapshot.message ?? "지금은 고칠 수 없습니다.";
}

export function StudentSheet({ courseId, studentId, template: initialTemplate, entry }: Props) {
  const hydrated = useHydrated();
  const [template, setTemplate] = useState(initialTemplate);
  const [saver, setSaver] = useState<Autosaver | null>(null);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [openLong, setOpenLong] = useState<{ rowId: string; key: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const templateId = initialTemplate.id;
  const initial = useMemo(() => confirmedOf(entry), [entry]);
  const fallback = useMemo<SaveSnapshot>(
    () => ({ state: "saved", message: null, entry: { id: initial.id, version: initial.version, status: initial.status }, rows: initial.rows, unsaved: false, readOnly: false }),
    [initial],
  );
  const snapshot = useSyncExternalStore(saver?.subscribe ?? noopSubscribe, saver?.getSnapshot ?? (() => fallback), () => fallback);

  // 템플릿이 바뀌었다(409 template_stale): 목록을 다시 읽어 이 템플릿의 최신 정의로 바꾼다.
  const refreshTemplate = useCallback(async () => {
    const found = (await fetchMyEntries(courseId))?.find((e) => e.template.id === templateId);
    if (!found) throw new Error("template gone");
    setTemplate(found.template);
  }, [courseId, templateId]);

  // 저장기: 이 기기에 보관된 변경이 있으면 서버 내용 위에 올려 다시 보낸다(새로고침·재방문·다른 기기).
  useEffect(() => {
    let alive = true;
    let current: Autosaver | null = null;
    let unregister = () => {};
    void (async () => {
      const store = browserPendingStore();
      const record = (await store?.get(studentId, templateId).catch(() => null)) ?? null;
      if (!alive) return;
      current = new Autosaver({ studentId, courseId, templateId, confirmed: initial, pending: record?.changes, transport: createHttpTransport(courseId), store, refreshTemplate });
      unregister = getPendingSync().registerLive(templateId, current);
      setSaver(current);
      if (current.getSnapshot().unsaved) void current.flush();
    })();
    return () => {
      alive = false;
      unregister();
      if (current) {
        void current.flush(); // 화면을 떠나도 보내던 것은 끝까지 보낸다(보관분은 기기에 남아 있다)
        current.dispose();
      }
    };
  }, [courseId, studentId, templateId, initial, refreshTemplate]);

  // 그리드 진입 시 사이드바를 접는다(저장하지 않는 임시 값이라 사용자의 선택은 그대로다).
  useEffect(() => {
    setSidebarOverride("collapsed");
    return () => setSidebarOverride(null);
  }, []);

  // 화상 키보드: 보이는 영역이 줄면 그리드 높이를 맞추고, 활성 셀을 머리글 아래·화면 위쪽으로 올린다.
  useEffect(() => {
    const vv = window.visualViewport;
    const container = scrollRef.current;
    if (!vv || !container) return;
    const fit = () => {
      const keyboard = vv.height < window.innerHeight - 120;
      container.style.maxHeight = keyboard ? `${gridMaxHeight(vv.height, 8)}px` : "70dvh";
      const active = document.activeElement;
      if (keyboard && active instanceof HTMLElement && container.contains(active)) placeActiveCell(active, container);
    };
    vv.addEventListener("resize", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      container.style.maxHeight = "70dvh";
    };
  }, []);
  const onFocusCapture = (event: React.FocusEvent) => {
    const target = event.target;
    if (scrollRef.current && target instanceof HTMLElement && target.closest("td")) placeActiveCell(target, scrollRef.current);
  };

  const rows = useMemo(() => displayRows(template, snapshot.rows), [template, snapshot.rows]);
  const growable = template.rowMode === "growable";
  const disabled = !hydrated || !saver || snapshot.readOnly;

  const onCellChange = useCallback(
    (rowId: string, key: string, value: unknown) => {
      saver?.edit((p) => setCell(p, rowId, key, value));
      setMissing((prev) => {
        if (!prev.has(cellId(rowId, key))) return prev;
        const next = new Set(prev);
        next.delete(cellId(rowId, key));
        return next;
      });
    },
    [saver],
  );
  const onLeave = useCallback(() => saver?.blur(), [saver]);
  const onOpenLong = useCallback((rowId: string, key: string) => setOpenLong({ rowId, key }), []);
  const onAddRow = useCallback(() => {
    const id = newRowId();
    saver?.edit((p) => addRow(p, id));
    saver?.blur(); // 행 추가는 바로 저장한다
  }, [saver]);
  const onRemoveRow = useCallback(
    (rowId: string) => {
      const has = Object.keys(saver?.getSnapshot().rows.find((r) => r.id === rowId)?.cells ?? {}).length > 0;
      if (has && !window.confirm("이 행에 쓴 내용이 함께 지워집니다. 행을 삭제할까요?")) return;
      saver?.edit((p) => removeRow(p, rowId));
      saver?.blur();
    },
    [saver],
  );

  const submit = async () => {
    if (!saver || submitting) return;
    if (!window.confirm("제출하면 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다. 제출할까요?")) return;
    setSubmitting(true);
    setSubmitMessage(null);
    setMissing(new Set());
    try {
      await saver.retry(); // 아직 보내지 못한 변경을 먼저 저장한다(제출은 서버에 저장된 내용을 확정한다)
      await saver.settled();
      const now = saver.getSnapshot();
      if (now.unsaved) return setSubmitMessage("저장하지 못한 내용이 있어 아직 제출하지 않았습니다. 저장 상태를 확인한 뒤 다시 눌러 주세요.");
      if (now.entry.id === null) return setSubmitMessage("아직 입력한 내용이 없어 제출할 수 없습니다.");
      const result = await submitEntry(courseId, now.entry.id);
      if (result.kind === "ok") {
        saver.setConfirmed(result.entry);
        return setSubmitMessage("제출했습니다.");
      }
      if (result.kind === "missing") {
        const cells = result.missing.filter((m): m is MissingRequired & { rowId: string; key: string } => m.rowId !== null && m.key !== null);
        setMissing(new Set(cells.map((m) => cellId(m.rowId, m.key))));
        // 행이 하나도 없어 빠진 경우(rowId null)는 강조할 셀이 없으므로 안내 문장으로 따로 알린다.
        const noRows = result.missing.some((m) => m.rowId === null);
        setSubmitMessage(noRows ? "행을 1개 이상 입력한 뒤 제출해 주세요." : `${result.message} 빨간 표시가 된 칸을 채운 뒤 다시 제출해 주세요.`);
        return;
      }
      setSubmitMessage(result.message);
    } finally {
      setSubmitting(false);
    }
  };

  const dialogRow = openLong ? rows.find((r) => r.id === openLong.rowId) : undefined;
  const dialogColumn = openLong ? template.columns.find((c) => c.key === openLong.key) : undefined;
  const dialogLabel = dialogRow && dialogColumn ? `${rows.indexOf(dialogRow) + 1}번째 행 ${dialogColumn.label}` : "";
  const submittable = template.mode === "assessment";

  return (
    <div onFocusCapture={onFocusCapture} className="flex flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-head font-normal text-fg-muted">{MODE_LABEL[template.mode]}</p>
          <h1 className="break-words text-2xl font-semibold">{template.title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SaveStatus snapshot={snapshot} onRetry={() => void saver?.retry()} />
          {submittable && (
            <button type="button" onClick={() => void submit()} disabled={disabled || submitting} className={BTN_PRIMARY}>
              <Send aria-hidden className="size-4" />
              제출
            </button>
          )}
        </div>
      </header>

      {snapshot.readOnly && (
        <p role="status" data-testid="sheet-locked" className="rounded border border-line bg-bg-subtle p-3 text-fg-muted">
          {lockedText(snapshot)}
        </p>
      )}
      {submitMessage && (
        <p role="alert" data-testid="submit-message" className={`rounded border p-3 ${missing.size > 0 || !snapshot.readOnly ? "border-danger text-danger" : "border-line text-fg"}`}>
          {submitMessage}
        </p>
      )}
      {growable && rows.length === 0 && <p className="rounded border border-line bg-bg-subtle p-3 text-fg-muted">아직 행이 없습니다. 아래 &quot;행 추가&quot;를 눌러 시작하세요.</p>}

      <SheetGrid
        scrollRef={scrollRef}
        mode={template.mode}
        columns={template.columns}
        rows={rows}
        growable={growable}
        atRowLimit={rows.length >= LIMITS.growableRows}
        rowLimit={LIMITS.growableRows}
        disabled={disabled}
        missing={missing}
        onCellChange={onCellChange}
        onOpenLong={onOpenLong}
        onLeave={onLeave}
        onAddRow={onAddRow}
        onRemoveRow={onRemoveRow}
      />

      {openLong && dialogRow && (
        <LongTextDialog
          title={dialogLabel}
          value={typeof dialogRow.cells[openLong.key] === "string" ? (dialogRow.cells[openLong.key] as string) : ""}
          onChange={(value) => onCellChange(openLong.rowId, openLong.key, value)}
          onClose={() => {
            setOpenLong(null);
            onLeave();
          }}
        />
      )}
    </div>
  );
}
