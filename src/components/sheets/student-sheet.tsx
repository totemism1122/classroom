"use client";

import { Send } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { registerBeforeLogout } from "@/lib/logout-hooks";
import { closingAdvice, TabAccessBanner } from "@/components/access/tab-access-banner";
import { useTabAccess } from "@/components/access/use-tab-access";
import { EndingSoon } from "@/components/access/ending-soon";
import { BottomNotices } from "@/components/access/bottom-notices";
import { useWide } from "@/components/shell/wide";
import { DeadlineText } from "./deadline-text";
import { DroppedValues } from "./dropped-values";
import { combinePhase, createTimeGate, type TimeGate } from "./time-gate";
import type { WatermarkStudent } from "@/components/protect/watermark";
import { onEntryChange } from "@/lib/entry-channel";
import { recordWrite } from "@/lib/student-writes";
import { useHydrated } from "@/lib/use-hydrated";
import type { MissingRequired } from "@/modules/sheets/cells";
import { Autosaver, type DroppedValue, type SaveSnapshot } from "@/modules/sheets/client/autosave";
import { addRow, removeRow, setCell, type PendingChanges, type RowData } from "@/modules/sheets/client/changes";
import { confirmedOf, createHttpTransport, fetchMyEntries, submitEntry, toDeadlineCheck } from "@/modules/sheets/client/http";
import { aboutOf, browserPendingStore } from "@/modules/sheets/client/offline-store";
import { getPendingSync } from "@/modules/sheets/client/sync-singleton";
import { dropInvalidChanges, type Known } from "@/modules/sheets/client/validate";
import type { EntryView, NoteView } from "@/modules/sheets/entries";
import type { StudentTemplate } from "@/modules/sheets/templates";
import { LIMITS } from "@/modules/sheets/types";
import type { ProblemRefView } from "@/modules/sheets/problem-cells";
import { ImageDialog } from "./image-dialog";
import { LongTextDialog } from "./long-text-dialog";
import { paneFold } from "./pane-fold";
import { useHoldRejected, WritePane } from "./write-pane";
import { defaultRowId, keptRowId } from "./write-pane-rows";
import { NoteDialog } from "./note-dialog";
import { RestoreHistory, restoreBlocked } from "./restore-history";
import { ProblemDialog } from "./problem-dialog";
import { SaveStatus } from "./save-status";
import { submitQuestion } from "./submit-question";
import { lockedText } from "./locked-text";
import { isRestoringFocus } from "./grid-arrows";
import { cellId, SheetGrid } from "./sheet-grid";
import { cellShown, gridMaxHeight, placeActiveCell, keyboardUp } from "./viewport";

// 학생 그리드 화면(이슈 108): 자동 저장·오프라인 보관·제출. 저장 규칙은 modules/sheets/client/autosave.ts에 있고 여기는 화면과 이어 주는 일만 한다.

type Props = { courseId: string; studentId: string; /** 문항 창의 워터마크에 쓰는 내 번호·이름 */ student: WatermarkStudent; template: StudentTemplate; entry: EntryView; /** 화면을 그릴 때의 내 마감(연장 반영) */ dueAt: string | null; duePassed: boolean };

const noopSubscribe = () => () => {};
/** 쓰기 칸이 열려 있으면 긴 글 단추는 창을 열지 않는다(표의 onPickCell이 쓰기 칸의 글 상자로 보낸다). */
const ignore = () => {};
const BTN_PRIMARY = "inline-flex min-h-touch items-center justify-center gap-2 rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-fg-muted";

const BTN_SECONDARY = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-6 text-head text-fg hover:bg-accent-soft";
const BTN_PANE = "hidden min-h-touch shrink-0 items-center justify-center rounded border border-line-strong bg-bg px-4 text-head text-fg hover:bg-accent-soft aria-pressed:bg-accent-soft disabled:text-fg-muted lg:inline-flex print:hidden";
const MODE_LABEL = { assessment: "수행평가", portfolio: "포트폴리오" } as const;

/** 고정 행은 r1…rN을 모두 보이고(값이 없는 행도), 가변 행은 엔트리의 행 순서 그대로다. */
function displayRows(template: StudentTemplate, rows: RowData[]): RowData[] {
  if (template.rowMode !== "fixed") return rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return Array.from({ length: template.rowCount ?? 0 }, (_, n) => byId.get(`r${n + 1}`) ?? { id: `r${n + 1}`, cells: {} });
}

const newRowId = () => crypto.randomUUID();

// 「제출」은 표를 잠그고 진행하므로 응답이 없어도 풀려야 한다(이슈 319). 저장·제출 요청을 각각 이만큼 기다린다.
const SUBMIT_WAIT_MS = 30_000;
const RECHECK_WAIT_MS = 10_000;
function abortAfter(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
const whenAborted = (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

const UNREADABLE = "최신 내용을 불러오지 못했습니다. 연결을 확인하고 다시 불러와 주세요.";

/** 「제출」 뒤의 안내 가운데 나중에 결과가 분명해지면 거두는 것(이슈 319). */
type SubmitNote =
  /** 저장이 끝나지 않아 제출하지 않았다: 저장되면 거둔다. */
  | { kind: "unsaved" }
  /** 제출됐는지 모른다: 제출됨을 읽거나 그 뒤의 저장이 앞서면(제출되지 않았다) 결과를 알린다. connected는 그 뒤에 서버의 답을 받았는가. */
  | { kind: "doubt"; version: number; connected: boolean }
  /** 제출되지 않았다고 알렸다: 나중에 다른 곳에서 제출되면 바꾼다. */
  | { kind: "unsubmitted" }
  /** 제출되지 않은 까닭과 다시 누를 것을 알렸다: 표가 잠기면 거둔다(이슈 330). */
  | { kind: "retry"; text: string };

function noteText(note: SubmitNote): string {
  if (note.kind === "unsaved") return "저장하지 못한 내용이 있어 아직 제출하지 않았습니다. 저장 상태를 확인한 뒤 다시 눌러 주세요.";
  if (note.kind === "retry") return note.text;
  if (note.kind === "unsubmitted") return "제출되지 않았습니다. 「제출」을 다시 눌러 주세요.";
  return `제출됐는지 확인하지 못했습니다. 이미 제출됐다면 지금부터 쓰는 글은 저장되지 않습니다. ${note.connected ? "새로 고쳐" : "인터넷이 연결되면"} 확인한 뒤 이어 써 주세요.`;
}

export function StudentSheet({ courseId, studentId, student, template: initialTemplate, entry, dueAt, duePassed }: Props) {
  const hydrated = useHydrated();
  const [template, setTemplate] = useState(initialTemplate);
  const [saver, setSaver] = useState<Autosaver | null>(null);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);
  const [submitNote, setSubmitNote] = useState<SubmitNote | null>(null);
  // 「제출」이 진행 중인 단계. 그동안 버튼에 보인다.
  const [submitting, setSubmitting] = useState<"저장하는 중…" | "제출하는 중…" | null>(null);
  // 쓰고 있는 긴 글(긴 글 창 또는 쓰기 칸의 글 상자). 글을 여기에도 둔다: 쓰는 중에 그 열·행이 없어지면 셀 값이 표에서 빠지기 때문이다(이슈 207).
  const [writing, setWriting] = useState<{ rowId: string; key: string; label: string; text: string; inDialog: boolean } | null>(null);
  // 쓰기 칸(ADR 0040 7절): 1024px 이상이고 접지 않았을 때. 서버와 하이드레이션 때는 없다.
  const wide = useWide();
  const folded = useSyncExternalStore(paneFold.subscribe, paneFold.read, () => false);
  const paneOpen = wide && !folded;
  const [opened, setOpened] = useState<{ id: string; index: number } | null>(null);
  const paneRef = useRef<HTMLElement>(null);
  const [goneLong, setGoneLong] = useState<DroppedValue | null>(null);
  // 화면이 본 적 있는 열 이름·행 번호(양식에서 빠진 값의 이름을 잇는다)
  const known = useRef<Known>({ labels: {}, rowNumbers: {} });
  const [openImage, setOpenImage] = useState<{ rowId: string; key: string } | null>(null);
  const [openProblem, setOpenProblem] = useState<{ rowId: string; key: string; kind: "pick" | "view" } | null>(null);
  const [notes, setNotes] = useState<NoteView[]>(entry.notes);
  const [openNote, setOpenNote] = useState<{ rowId: string; key: string } | null>(null);
  const [ready, setReady] = useState(false); // 마운트 때 서버의 최신 엔트리를 읽는 동안 입력을 막는다
  const scrollRef = useRef<HTMLDivElement>(null);
  // 시간표(이슈 145): 서버 기준으로 종료 1분 전 경고, 종료되면 저장을 먼저 끝내고 닫는다, 다시 열리면 보관분을 보내며 이어서 쓴다.
  const access = useTabAccess(courseId, initialTemplate.mode, initialTemplate.id);
  const phase = combinePhase(access.phase, access.deadline?.phase ?? null);
  const [timeLocked, setTimeLocked] = useState(false);
  const timeLockedRef = useRef(false);

  const templateId = initialTemplate.id;
  const initial = useMemo(() => confirmedOf(entry), [entry]);
  const fallback = useMemo<SaveSnapshot>(
    () => ({ state: "saved", message: null, entry: { id: initial.id, version: initial.version, status: initial.status, submittedAt: initial.submittedAt }, rows: initial.rows, unsaved: false, readOnly: false, notice: null, dropped: [], lostUnsaved: false, unstored: false, choice: false }),
    [initial],
  );
  const snapshot = useSyncExternalStore(saver?.subscribe ?? noopSubscribe, saver?.getSnapshot ?? (() => fallback), () => fallback);

  // 목록을 다시 읽어 이 템플릿의 최신 정의로 바꾼다(409 template_stale·셀 오류 뒤). 읽지 못하면 null.
  const reloadTemplate = useCallback(async () => {
    const fetched = await fetchMyEntries(courseId, studentId);
    if (fetched.kind !== "ok") return null;
    const found = fetched.entries.find((e) => e.template.id === templateId);
    if (!found) return null;
    setTemplate(found.template);
    return found.template;
  }, [courseId, studentId, templateId]);

  // 저장기: 키(템플릿)마다 하나를 나눠 쓴다. 이 기기에 보관된 변경이 있으면 서버 내용 위에 올려 다시 보낸다(새로고침·재방문·다른 기기).
  // 마운트 때 서버의 최신 엔트리를 한 번 읽는다: 뒤로 가기가 옛 화면 데이터를 다시 쓸 수 있어, 서버 버전이 더 높으면 그 내용으로 바꾼다. 읽는 동안 입력은 막는다.
  useEffect(() => {
    let alive = true;
    let release = () => {};
    let unlisten = () => {};
    void (async () => {
      const store = browserPendingStore();
      // 양식을 다시 읽는 일. 화면 없는 전송이 먼저 만든 저장기를 빌릴 때도 붙인다.
      const screen = {
        refreshTemplate: async () => {
          if (!(await reloadTemplate())) throw new Error("template gone");
        },
        revalidate: async (changes: PendingChanges) => {
          const fresh = await reloadTemplate();
          return fresh ? dropInvalidChanges(fresh, changes, known.current) : null;
        },
      };
      const held = getPendingSync().acquire(
        studentId,
        templateId,
        (owner) =>
          new Autosaver({
            ...owner,
            studentId,
            courseId,
            templateId,
            confirmed: initial,
            checkDeadline: async () => toDeadlineCheck(await fetchMyEntries(courseId, studentId), templateId),
            transport: createHttpTransport(courseId, studentId, setNotes),
            store,
            about: aboutOf(initialTemplate.title, initialTemplate.columns),
            ...screen,
          }),
      );
      held.saver.attach(screen);
      release = held.release;
      const current = held.saver;
      setSaver(current);

      // 서버의 지금 상태를 읽어 화면을 맞춘다. 읽는 동안 쓴 글은 그대로 그 위에 얹힌다.
      const reread = async () => {
        const fetched = await fetchMyEntries(courseId, studentId);
        if (!alive) return;
        if (fetched.kind === "session_changed") current.stopForSessionChange();
        else if (fetched.kind === "ok") {
          const found = fetched.entries.find((e) => e.template.id === templateId);
          const mine = current.getSnapshot().entry;
          if (found && (found.entry.version > mine.version || found.entry.status !== mine.status)) current.setConfirmed(confirmedOf(found.entry));
          if (found) {
            setTemplate(found.template);
            setNotes(found.entry.notes);
          }
        }
      };
      // 다른 탭이 이 표에 썼다(「포트폴리오에 담기」, ADR 0037 6절): 보내던 저장이 끝난 뒤 다시 읽는다.
      unlisten = onEntryChange({ studentId, templateId }, () => void current.settled().then(reread));
      await reread();
      if (!alive) return;
      setReady(true);
      void current.flush(); // 이 기기에 남은 보관 행을 이어받아 보낸다
    })();
    return () => {
      alive = false;
      unlisten();
      release(); // 빌린 저장기를 돌려준다(보내던 것은 끝까지 보내고, 쓰는 곳이 없으면 정리한다)
    };
  }, [courseId, studentId, templateId, initial, reloadTemplate, initialTemplate.title, initialTemplate.columns]);

  // 시간표(createTimeGate): 종료 1분 전에 한 번 저장하고, 종료되면 저장을 기다리지 않고 바로 잠근 채 저장을 시도한다(서버가 423이면 저장기가 IndexedDB에 보관).
  // 다시 열리면(서버가 열렸다고 답함) 입력을 열고 보관분을 보낸다. 쓰던 셀의 값은 저장기가 쥐고 있어 닫혀도 화면에 그대로 있다.
  const gateRef = useRef<TimeGate | null>(null);
  useEffect(() => {
    if (!saver) return;
    gateRef.current = createTimeGate(saver, (locked) => {
      timeLockedRef.current = locked;
      setTimeLocked(locked);
    });
    return () => {
      gateRef.current = null;
    };
  }, [saver]);
  useEffect(() => {
    if (saver) gateRef.current?.apply(phase);
  }, [phase, saver]);

  // 모든 입력 경로(셀·긴 글 창·사진·행 추가·삭제)가 저장기에 변경을 넣는 단 하나의 문. 잠긴 동안은 새 변경을 받지 않아 종료 뒤 입력이 서버로 가지 않는다.
  const edit = useCallback((change: (p: PendingChanges) => PendingChanges): boolean => (timeLockedRef.current ? false : (saver?.edit(change) ?? false)), [saver]);

  // 화상 키보드: 보이는 영역이 줄면 그리드 높이를 맞추고, 활성 셀을 머리글 아래·화면 위쪽으로 올린다.
  useEffect(() => {
    const vv = window.visualViewport;
    const container = scrollRef.current;
    if (!vv || !container) return;
    const fit = () => {
      const keyboard = keyboardUp(vv, document.documentElement.clientHeight);
      const focused = document.activeElement;
      const active = focused instanceof HTMLElement && container.contains(focused) ? focused : null;
      // 높이를 줄이기 전에 본다: 줄이면 보이던 칸이 상자 밖으로 나가고, 짧아진 문서에서는 되밀 수 없다(iPadOS)
      if (active && cellShown(active, container)) return;
      container.style.maxHeight = keyboard ? `${gridMaxHeight(vv.height, 8)}px` : "70dvh";
      if (keyboard && active) placeActiveCell(active, container);
    };
    vv.addEventListener("resize", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      container.style.maxHeight = "70dvh";
    };
  }, []);
  const onFocusCapture = (event: React.FocusEvent) => {
    const target = event.target;
    if (scrollRef.current && target instanceof HTMLElement && target.closest("td") && !isRestoringFocus()) placeActiveCell(target, scrollRef.current);
  };

  const rows = useMemo(() => displayRows(template, snapshot.rows), [template, snapshot.rows]);
  const growable = template.rowMode === "growable";
  // 「제출」이 끝날 때까지 잠근다: 그 사이에 쓴 글은 제출에 빠져 버려지거나, 먼저 저장되면 제출이 충돌로 거부된다(이슈 319).
  const disabled = !hydrated || !saver || !ready || snapshot.readOnly || timeLocked || submitting !== null;
  const submitRef = useRef<HTMLButtonElement>(null);
  const wasSubmitting = useRef(false);
  // 「제출」을 누른 횟수. 앞선 확인이 늦게 끝나면 그 뒤에 누른 제출의 안내를 건드리지 않는다.
  const submitCountRef = useRef(0);
  useEffect(() => {
    // 잠그며 초점이 문서로 빠졌으면, 다시 누를 수 있게 「제출」에 돌려준다(제출됐으면 버튼이 꺼져 옮기지 않는다).
    if (wasSubmitting.current && submitting === null && document.activeElement === document.body) submitRef.current?.focus();
    wasSubmitting.current = submitting !== null;
  }, [submitting]);

  const onCellChange = useCallback(
    (rowId: string, key: string, value: unknown) => {
      edit((p) => setCell(p, rowId, key, value));
      setMissing((prev) => {
        if (!prev.has(cellId(rowId, key))) return prev;
        const next = new Set(prev);
        next.delete(cellId(rowId, key));
        return next;
      });
    },
    [edit],
  );
  const onLeave = useCallback(() => saver?.blur(), [saver]);
  const startWriting = useCallback(
    (rowId: string, key: string, inDialog: boolean) => {
      const text = saver?.getSnapshot().rows.find((r) => r.id === rowId)?.cells[key];
      const number = known.current.rowNumbers[rowId];
      setWriting({ rowId, key, label: `${number}번째 행 ${known.current.labels[key]}`, text: typeof text === "string" ? text : "", inDialog });
    },
    [saver],
  );
  const onOpenLong = useCallback((rowId: string, key: string) => startWriting(rowId, key, true), [startWriting]);
  const onWriteStart = useCallback((rowId: string, key: string) => startWriting(rowId, key, false), [startWriting]);
  const onWrite = useCallback(
    (rowId: string, key: string, value: string | null) => {
      setWriting((w) => w && { ...w, text: value ?? "" });
      onCellChange(rowId, key, value);
    },
    [onCellChange],
  );
  const onWriteEnd = useCallback(() => setWriting(null), []);
  // 쓰기 칸에 행을 연다. 쓰던 칸을 먼저 떠난다(조합 중인 글자까지 저장 흐름에 들어간다). iPad Safari는 단추를 눌러도 초점이 남는다.
  const openRow = useCallback((rowId: string) => {
    const active = document.activeElement;
    const field = active instanceof HTMLElement && paneRef.current?.contains(active) ? active.closest<HTMLElement>("[data-row]") : null;
    if (field && field.dataset.row !== rowId) (active as HTMLElement).blur(); // 「앞 행」·「다음 행」의 초점은 그대로 둔다
    setOpened((now) => (now?.id === rowId ? now : { id: rowId, index: 0 }));
  }, []);
  const onOpenImage = useCallback((rowId: string, key: string) => setOpenImage({ rowId, key }), []);
  const onOpenNote = useCallback((rowId: string, key: string) => setOpenNote({ rowId, key }), []);
  const noteMap = useMemo(() => new Map(notes.map((n) => [cellId(n.rowId, n.key), n.body])), [notes]);
  const onOpenProblem = useCallback((rowId: string, key: string, kind: "pick" | "view") => setOpenProblem({ rowId, key, kind }), []);

  // 사진: 올린 사진의 id를 image 셀 값(id 배열)에 더하고 빼는 일반 셀 변경이다(자동 저장·오프라인 보관·409 병합이 그대로 적용된다). 값은 저장기의 최신 화면 값에서 읽는다.
  const photoIds = useCallback((rowId: string, key: string): string[] => {
    const value = saver?.getSnapshot().rows.find((r) => r.id === rowId)?.cells[key];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  }, [saver]);
  const onAddPhoto = useCallback(
    (rowId: string, key: string, id: string) => {
      if (!edit((p) => setCell(p, rowId, key, [...photoIds(rowId, key), id]))) return false;
      saver?.blur(); // 사진은 올리자마자 저장한다
      return true;
    },
    [saver, edit, photoIds],
  );
  const onRemovePhoto = useCallback(
    (rowId: string, key: string, id: string) => {
      const rest = photoIds(rowId, key).filter((x) => x !== id);
      edit((p) => setCell(p, rowId, key, rest.length > 0 ? rest : null));
      saver?.blur();
    },
    [saver, edit, photoIds],
  );
  const addHold = useHoldRejected(paneRef);
  const onAddRow = () => {
    if (addHold.stay()) return;
    const id = newRowId();
    if (!edit((p) => addRow(p, id))) return;
    saver?.blur(); // 행 추가는 바로 저장한다
    if (paneOpen) openRow(id); // 새 행을 쓰기 칸에 연다(초점은 옮기지 않는다)
  };
  const onRemoveRow = useCallback(
    (rowId: string) => {
      const has = Object.keys(saver?.getSnapshot().rows.find((r) => r.id === rowId)?.cells ?? {}).length > 0;
      if (has && !window.confirm("이 행에 쓴 내용이 함께 지워집니다. 행을 삭제할까요?")) return;
      setWriting((w) => (w?.rowId === rowId ? null : w)); // 내가 지운 행의 글은 떼어 낸 값이 아니다
      edit((p) => removeRow(p, rowId));
      saver?.blur();
    },
    [saver, edit],
  );

  // 올리고 있는 사진 수(사진 창을 닫아도 올리기는 이어진다). 제출은 막지 않고, 그 사진이 빠진다는 것을 확인창에서 알린다.
  const uploadingRef = useRef(0);
  // 사진 창을 닫은 뒤의 실패 안내. 그 실패 뒤에 시작한 업로드가 모두 성공하면 그 안내만 지운다(제출 안내는 남긴다).
  const startedRef = useRef(0);
  const photoFailureRef = useRef<{ message: string; startedBefore: number } | null>(null);
  const onUploadStart = useCallback(() => {
    uploadingRef.current++;
    const order = ++startedRef.current;
    return (uploaded: boolean) => {
      uploadingRef.current--;
      const failure = photoFailureRef.current;
      if (uploaded && failure && order > failure.startedBefore) setSubmitMessage((current) => (current === failure.message ? null : current));
    };
  }, []);
  // 올리는 중에 문서를 떠나면 그 사진은 올라가지 않는다.
  useEffect(
    () =>
      registerBeforeLogout(async (reason) =>
        uploadingRef.current > 0 ? `사진을 올리는 중입니다. ${reason === "switch" ? "과목을 바꾸면" : "로그아웃하면"} 올라가지 않을 수 있습니다.` : null,
      ),
    [],
  );
  const onPhotoFailed = useCallback((message: string) => {
    photoFailureRef.current = { message, startedBefore: startedRef.current };
    setSubmitMessage(message);
  }, []);

  const submit = async () => {
    if (!saver || submitting) return;
    // 잠그기 전에 쓰던 칸을 떠난다: 조합 중인 글자까지 저장기에 들어간다.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    submitCountRef.current++;
    setSubmitting("저장하는 중…");
    setSubmitMessage(null);
    setSubmitNote(null);
    setMissing(new Set());
    try {
      const saving = abortAfter(SUBMIT_WAIT_MS);
      // 아직 보내지 못한 변경을 먼저 저장한다(제출은 서버에 저장된 내용을 확정한다)
      await Promise.race([saver.retry(saving).then(() => saver.settled()), whenAborted(saving)]);
      const now = saver.getSnapshot();
      if (now.unsaved || now.state === "offline") return setSubmitNote({ kind: "unsaved" });
      if (now.entry.id === null) return setSubmitNote({ kind: "retry", text: "아직 입력한 내용이 없어 제출할 수 없습니다." });
      // 저장을 마친 뒤에 한 번만 묻는다. 다른 탭의 글은 막지 않는다: 찾지 못하는 멈춘 탭이 있어도 제출할 수 있어야 한다.
      if (!window.confirm(submitQuestion({ message: template.submitMessage, uploading: uploadingRef.current > 0, elsewhere: now.state === "elsewhere" }))) return;
      setSubmitting("제출하는 중…");
      const result = await submitEntry(courseId, studentId, now.entry.id, now.entry.version, abortAfter(SUBMIT_WAIT_MS));
      if (result.kind === "session_changed") {
        saver.stopForSessionChange();
        return;
      }
      if (result.kind === "conflict") {
        saver.setConfirmed(result.current);
        return setSubmitNote({ kind: "retry", text: "다른 곳에서 내용이 바뀌어 제출하지 않았습니다. 바뀐 내용을 확인한 뒤 다시 눌러 주세요." });
      }
      if (result.kind === "ok") {
        saver.setConfirmed(result.entry);
        return setSubmitMessage("제출했습니다.");
      }
      if (result.kind === "missing") {
        const cells = result.missing.filter((m): m is MissingRequired & { rowId: string; key: string } => m.rowId !== null && m.key !== null);
        setMissing(new Set(cells.map((m) => cellId(m.rowId, m.key))));
        // 행이 하나도 없어 빠진 경우(rowId null)는 강조할 셀이 없으므로 안내 문장으로 따로 알린다.
        const noRows = result.missing.some((m) => m.rowId === null);
        setSubmitNote({ kind: "retry", text: noRows ? "행을 1개 이상 입력한 뒤 제출해 주세요." : `${result.message} 빨간 표시가 된 칸을 채운 뒤 다시 제출해 주세요.` });
        return;
      }
      if (result.kind === "unknown") {
        // 답이 없거나 유실돼도 서버는 처리했을 수 있다: 지금 상태를 읽어 확인한다.
        const problem = await reread(abortAfter(RECHECK_WAIT_MS));
        if (saver.getSnapshot().state === "locked") {
          recordWrite(studentId, courseId); // 답은 잃었지만 서버는 처리했다
          return setSubmitMessage("제출했습니다.");
        }
        return setSubmitNote({ kind: "doubt", version: now.entry.version, connected: problem !== UNREADABLE });
      }
      setSubmitNote({ kind: "retry", text: result.message });
    } finally {
      setSubmitting(null);
    }
  };

  // 「이전 저장본」(ADR 0035)
  const saveFirst = async () => {
    if (!saver) return "아직 준비 중입니다.";
    await saver.retry();
    await saver.settled();
    return restoreBlocked(saver.getSnapshot(), uploadingRef.current > 0);
  };
  const onRestored = (view: EntryView, keepNotices = false) => {
    // 답이 늦는 사이 더 새 내용을 읽었으면(다른 탭의 「담기」) 이 답은 옛것이다.
    if (saver && view.version < saver.getSnapshot().entry.version) return;
    saver?.setConfirmed(confirmedOf(view));
    setNotes(view.notes);
    if (keepNotices) return;
    setMissing(new Set());
    setSubmitMessage(null);
    setSubmitNote((note) => (note?.kind === "retry" ? null : note));
  };
  // 지금 내용을 읽어 화면을 맞춘다. 읽지 못했으면 까닭을 돌려준다.
  const reread = async (signal?: AbortSignal, submitCount = submitCountRef.current) => {
    const fetched = await fetchMyEntries(courseId, studentId, signal);
    if (fetched.kind === "session_changed") {
      saver?.stopForSessionChange();
      return null;
    }
    if (fetched.kind === "unauthorized") return "로그인이 끝났습니다. 화면을 새로 고쳐 다시 로그인해 주세요.";
    if (fetched.kind !== "ok") return UNREADABLE;
    const found = fetched.entries.find((e) => e.template.id === templateId);
    if (!found) return "표가 닫혀 있어 지금 내용을 읽지 못했습니다. 다시 열린 뒤 불러와 주세요. 다른 화면으로 가려면 새로 고쳐 주세요.";
    // 읽는 사이 저장이 떠났으면 그 답을 먼저 받는다. 이미 잠겼는데 다시 확정하면 저장기가 버린 변경의 안내를 0개로 덮어 지운다.
    await (signal ? Promise.race([saver?.settled(), whenAborted(signal)]) : saver?.settled());
    if (signal?.aborted) return UNREADABLE;
    if (saver?.getSnapshot().state !== "locked") onRestored(found.entry, submitCountRef.current !== submitCount);
    return null;
  };

  // 결과가 분명해진 안내는 바꾼다. 어느 길(자동 저장·다시 읽기)로든 잠겼으면 제출된 것이고, 잠기지 않은 채 버전이 앞섰으면 제출되지 않은 것이다.
  const locked = snapshot.state === "locked";
  if (submitNote && locked) {
    setSubmitNote(null);
    if (submitNote.kind === "doubt" || submitNote.kind === "unsubmitted") setSubmitMessage("제출했습니다.");
  } else if (submitNote?.kind === "unsaved" && snapshot.state === "saved" && !snapshot.unsaved) {
    setSubmitNote(null);
  } else if (submitNote?.kind === "doubt" && snapshot.entry.version > submitNote.version) {
    setSubmitNote({ kind: "unsubmitted" });
  }
  const submitAlert = submitMessage ?? (submitNote && noteText(submitNote));
  // 확인하지 못한 채 연결이 돌아오면 한 번 확인한다. 쓴 글을 먼저 보내고(제출됐으면 저장기가 잠기며 버린 수를 알린다), 잠기지 않았을 때만 읽는다:
  // 둘이 겹치면 버린 변경의 안내가 지워진다. 다시 끊겨 끝나지 않으면 다음 online에서 다시 한다.
  const recheck = useEffectEvent(async () => {
    if (!saver) return;
    const submitCount = submitCountRef.current;
    const saving = abortAfter(SUBMIT_WAIT_MS);
    await Promise.race([saver.retry(saving).then(() => saver.settled()), whenAborted(saving)]);
    if (saving.aborted || saver.getSnapshot().state === "locked") return;
    if ((await reread(abortAfter(RECHECK_WAIT_MS), submitCount)) === UNREADABLE || submitCountRef.current !== submitCount) return;
    setSubmitNote((note) => (note?.kind === "doubt" ? { ...note, connected: true } : note));
  });
  // 리스너는 확인할 것이 있는 동안 하나를 그대로 둔다: 그리기마다 바꿔 끼우면 online을 처리하는 중의 다시 그리기가 이 리스너를 건너뛴다.
  const doubting = submitNote?.kind === "doubt";
  useEffect(() => {
    if (!doubting) return;
    const check = () => void recheck();
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [doubting]);

  const writingRow = writing ? rows.find((r) => r.id === writing.rowId) : undefined;
  const writingColumn = writing ? template.columns.find((c) => c.key === writing.key) : undefined;
  const dialogLabel = writingRow && writingColumn ? `${rows.indexOf(writingRow) + 1}번째 행 ${writingColumn.label}` : "";
  // 쓰던 열·행이 없어졌다: 창을 닫고 글은 떼어 낸 값으로 넘긴다.
  if (writing && !(writingRow && writingColumn?.type === "long_text")) {
    const { rowId, key, label, text } = writing;
    if (text) setGoneLong({ rowId, key, label, text, reason: writingRow ? "열이 없어졌습니다." : "행이 없어졌습니다." });
    setWriting(null);
  } else if (writing && !writing.inDialog && !paneOpen) {
    setWriting(null); // 접었거나 좁아졌다: 글은 저장기에 있다
  }
  // 처음 여는 행은 서버의 지금 내용을 읽은 뒤 한 번 정한다(쓰는 동안 필수 칸이 찼다고 옮겨 가지 않는다).
  const openedAt = opened ? rows.findIndex((r) => r.id === opened.id) : -1;
  if (paneOpen && ready && !opened && rows.length > 0) {
    setOpened({ id: defaultRowId(template, rows)!, index: 0 });
  } else if (opened && openedAt < 0) {
    const id = keptRowId(rows.map((r) => r.id), opened.id, opened.index);
    setOpened(id === null ? null : { id, index: opened.index });
  } else if (opened && openedAt !== opened.index) {
    setOpened({ id: opened.id, index: openedAt });
  }
  const openRowId = opened?.id ?? defaultRowId(template, rows);
  const onPickCell = (rowId: string, key: string | null) => {
    // 누름 안에서 초점을 줘야 iPad가 키보드를 올린다
    flushSync(() => openRow(rowId));
    if (!key || template.columns.find((c) => c.key === key)?.type !== "long_text") return;
    const area = paneRef.current?.querySelector<HTMLTextAreaElement>(`[data-key="${CSS.escape(key)}"] textarea`);
    area?.focus({ preventScroll: true });
    area?.setSelectionRange(area.value.length, area.value.length); // 긴 글 창처럼 글 끝에서 이어 쓴다
  };
  useEffect(() => {
    for (const column of template.columns) known.current.labels[column.key] = column.label;
    rows.forEach((row, i) => (known.current.rowNumbers[row.id] = i + 1));
  }, [template, rows]);
  useEffect(() => {
    if (goneLong) saver?.setAside(goneLong);
  }, [goneLong, saver]);
  const imageRow = openImage ? rows.find((r) => r.id === openImage.rowId) : undefined;
  const imageColumn = openImage ? template.columns.find((c) => c.key === openImage.key) : undefined;
  const problemRow = openProblem ? rows.find((r) => r.id === openProblem.rowId) : undefined;
  const problemColumn = openProblem ? template.columns.find((c) => c.key === openProblem.key) : undefined;
  const problemLabel = problemRow && problemColumn ? `${rows.indexOf(problemRow) + 1}번째 행 ${problemColumn.label}` : "";
  // 펼쳐 볼 문항: 서버가 알려 준 현재 상태가 공개일 때만 위치(소단원·난이도)가 있다.
  const problemRef = openProblem && problemRow ? (problemRow.cells[openProblem.key] as Partial<ProblemRefView> | undefined) : undefined;
  const noteRow = openNote ? rows.find((r) => r.id === openNote.rowId) : undefined;
  const noteColumn = openNote ? template.columns.find((c) => c.key === openNote.key) : undefined;
  const noteOf = openNote ? notes.find((n) => n.rowId === openNote.rowId && n.key === openNote.key) : undefined;
  const submittable = template.mode === "assessment";
  const advice = closingAdvice(snapshot);
  // 템플릿이 바뀌어 떼어 낸 값이 있던 칸도 안내가 보이는 동안 강조한다(남아 있는 칸만 보인다).
  const droppedPhotos = useMemo(() => snapshot.dropped.filter((d) => d.kind === "photo"), [snapshot.dropped]);
  const droppedProblems = useMemo(() => snapshot.dropped.filter((d) => d.kind === "problem"), [snapshot.dropped]);
  const droppedValues = useMemo(() => snapshot.dropped.filter((d) => d.kind === undefined), [snapshot.dropped]);
  const flagged = useMemo(() => new Set([...missing, ...snapshot.dropped.map((d) => cellId(d.rowId, d.key))]), [missing, snapshot.dropped]);

  return (
    <div onFocusCapture={onFocusCapture} data-notice-scope className="flex flex-col gap-4">
      <header className="flex items-start gap-3 max-md:flex-wrap">
        <div className="min-w-0 max-w-[50%] max-md:max-w-full max-md:flex-1">
          <p className="text-head font-normal text-fg-muted">
            {MODE_LABEL[template.mode]}
            {advice && <EndingSoon samples={[access.sample, access.deadline?.sample ?? null]} />}
          </p>
          <h1 className="break-words text-2xl font-semibold">{template.title}</h1>
        </div>
        {/* 저장 상태 앞에 둔다: 상태 글자는 「제출」 바로 옆에 있어야 한다(이슈 248) */}
        <button type="button" aria-pressed={folded} disabled={!hydrated} onClick={() => paneFold.write(!folded)} className={BTN_PANE}>
          표만 보기
        </button>
        <SaveStatus snapshot={snapshot} onRetry={() => void saver?.retry()} />
        {submittable && (
          <button ref={submitRef} type="button" onClick={() => void submit()} disabled={disabled} className={`${BTN_PRIMARY} shrink-0`}>
            <Send aria-hidden className="size-4" />
            {submitting ?? "제출"}
          </button>
        )}
      </header>

      <DeadlineText templateId={templateId} initialDueAt={dueAt} initialPassed={duePassed} data={access.poll.data} receivedAtMs={access.poll.receivedAtMs} />
      {/* 접었거나 좁으면 두 상자는 없는 것과 같다(contents): 구조를 그대로 둬 접을 때 안의 것이 다시 만들어지지 않는다 */}
      <div className={paneOpen ? "flex gap-4" : "contents"}>
        <div className={paneOpen ? "flex min-w-0 flex-1 flex-col gap-4" : "contents"}>
          <BottomNotices>
            {/* 낭독기가 읽도록 상자는 늘 두고 글만 바꾼다 */}
            <p role="status" className={submitting ? "rounded border border-line-strong bg-bg p-3" : "sr-only"}>
              {submitting ? "제출하는 중입니다." : ""}
            </p>
            {access.deadline?.phase === "closing" && advice && (
              <p role="alert" data-testid="deadline-warning" className="rounded border border-warning bg-bg p-3 text-warning">
                곧 마감입니다. {advice}
              </p>
            )}
            {access.deadline?.phase === "closed" && (
              <p role="status" data-testid="deadline-banner" className="rounded border border-line bg-bg-subtle p-3 text-fg-muted">
                마감이 지나 더 쓸 수 없습니다. 서버에 저장된 내용은 그대로 남아 있습니다.
              </p>
            )}
            <TabAccessBanner label={MODE_LABEL[template.mode]} advice={advice} access={access} />
          </BottomNotices>
          {snapshot.choice && (
            <div role="alert" data-testid="pending-choice" className="rounded border border-warning p-3 text-warning">
              <p>{snapshot.message}</p>
              <div className="mt-2 flex flex-wrap gap-3">
                <button type="button" disabled={timeLocked} onClick={() => void saver?.applyMine()} className={BTN_PRIMARY}>
                  올리기
                </button>
                <button type="button" onClick={() => window.confirm("이 기기에 남은 내용을 지울까요? 되돌릴 수 없습니다.") && void saver?.discardMine()} className={BTN_SECONDARY}>
                  버리기
                </button>
              </div>
            </div>
          )}
          {snapshot.readOnly && !snapshot.choice && (
            <p role="status" data-testid="sheet-locked" className="rounded border border-line bg-bg-subtle p-3 text-fg-muted">
              {lockedText(snapshot.entry, snapshot.message)}
            </p>
          )}
          {snapshot.notice && (
            <p role="status" data-testid="discard-notice" className="rounded border border-warning p-3 text-warning">
              {snapshot.notice}
            </p>
          )}
          {droppedPhotos.length > 0 && (
            <div role="status" data-testid="dropped-photos" className="rounded border border-warning p-3 text-warning">
              <p className="font-semibold">저장하지 못한 사진:</p>
              <ul className="mt-1 list-disc pl-5">
                {droppedPhotos.map((d) => (
                  <li key={`${d.rowId}|${d.key}`}>
                    {rows.findIndex((r) => r.id === d.rowId) + 1}번째 행 {template.columns.find((c) => c.key === d.key)?.label ?? d.key}: {d.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {droppedProblems.length > 0 && (
            <div role="status" data-testid="dropped-problems" className="rounded border border-warning p-3 text-warning">
              <p className="font-semibold">저장하지 못한 문항:</p>
              <ul className="mt-1 list-disc pl-5">
                {droppedProblems.map((d) => (
                  <li key={`${d.rowId}|${d.key}`}>
                    {rows.findIndex((r) => r.id === d.rowId) + 1}번째 행 {template.columns.find((c) => c.key === d.key)?.label ?? d.key}: {d.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <DroppedValues values={droppedValues} unsaved={snapshot.lostUnsaved} since={snapshot.lostSince} focus={goneLong} onFocused={() => setGoneLong(null)} onClose={() => saver?.closeDropped()} />
          {submitAlert && (
            <p role="alert" data-testid="submit-message" className={`rounded border p-3 ${missing.size > 0 || !snapshot.readOnly ? "border-danger text-danger" : "border-line text-fg"}`}>
              {submitAlert}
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
            missing={flagged}
            notes={noteMap}
            onOpenNote={onOpenNote}
            onCellChange={onCellChange}
            onOpenLong={paneOpen ? ignore : onOpenLong}
            onOpenImage={onOpenImage}
            pane={paneOpen ? { openRowId, onFocusRow: openRow, onPickCell } : undefined}
            onOpenProblem={onOpenProblem}
            onLeave={onLeave}
            onAddRow={onAddRow}
            onPressAddRow={addHold.onPress}
            onRemoveRow={onRemoveRow}
          />

          {saver && ready && snapshot.entry.id !== null && (
            <RestoreHistory
              courseId={courseId}
              studentId={studentId}
              entryId={snapshot.entry.id}
              columns={template.columns}
              rowsOf={(list) => displayRows(template, list)}
              editable={!disabled}
              saveFirst={saveFirst}
              onRestored={onRestored}
              reread={reread}
              onSessionChanged={() => saver.stopForSessionChange()}
            />
          )}
        </div>
        {paneOpen && (
          <WritePane
            paneRef={paneRef}
            columns={template.columns}
            rows={rows}
            rowId={openRowId}
            disabled={disabled}
            missing={flagged}
            notes={noteMap}
            cellId={cellId}
            onOpenRow={openRow}
            onCellChange={onCellChange}
            onLeave={onLeave}
            onWriteStart={onWriteStart}
            onWrite={onWrite}
            onWriteEnd={onWriteEnd}
            onOpenImage={onOpenImage}
            onOpenProblem={onOpenProblem}
            onOpenNote={onOpenNote}
          />
        )}
      </div>

      {openImage && imageRow && imageColumn?.type === "image" && saver && (
        <ImageDialog
          title={`${rows.indexOf(imageRow) + 1}번째 행 ${imageColumn.label}`}
          courseId={courseId}
          studentId={studentId}
          entryId={snapshot.entry.id}
          templateId={templateId}
          column={openImage.key}
          rowId={openImage.rowId}
          maxCount={imageColumn.maxCount ?? LIMITS.imageDefaultMaxCount}
          ids={photoIds(openImage.rowId, openImage.key)}
          editable={!disabled}
          lockedNote={snapshot.readOnly ? lockedText(snapshot.entry, snapshot.message) : null}
          prepare={() => saver.entryIdAfterFlush()}
          onEntryCreated={(created) => {
            if (saver.getSnapshot().entry.id === null) saver.setConfirmed(confirmedOf(created), true); // 그사이 자동 저장이 먼저 만들었으면 그 기준을 둔다
          }}
          onAdd={(id) => onAddPhoto(openImage.rowId, openImage.key, id)}
          onRemove={(id) => onRemovePhoto(openImage.rowId, openImage.key, id)}
          onUploadStart={onUploadStart}
          onFailedAfterClose={onPhotoFailed}
          onClose={() => setOpenImage(null)}
        />
      )}
      {openProblem && problemRow && problemColumn?.type === "problem_ref" && (openProblem.kind === "pick" ? !disabled : problemRef?.state === "open" && problemRef.unitId !== undefined && problemRef.difficulty !== undefined) && (
        <ProblemDialog
          title={openProblem.kind === "pick" ? `${problemLabel}: 문항 고르기` : `${problemLabel}: 문항 보기`}
          courseId={courseId}
          student={student}
          mode={
            openProblem.kind === "pick"
              ? {
                  kind: "pick",
                  onPick: (problemId) => {
                    onCellChange(openProblem.rowId, openProblem.key, { id: problemId });
                    onLeave(); // 고르자마자 저장한다
                    setOpenProblem(null);
                  },
                }
              : { kind: "view", problemId: problemRef!.id!, unitId: problemRef!.unitId!, difficulty: problemRef!.difficulty! }
          }
          onClose={() => setOpenProblem(null)}
        />
      )}
      {openNote && noteRow && noteColumn && noteOf && (
        <NoteDialog mode="view" title={`${rows.indexOf(noteRow) + 1}번째 행 ${noteColumn.label}: 선생님 메모`} body={noteOf.body} updatedAt={noteOf.updatedAt} onClose={() => setOpenNote(null)} />
      )}
      {writing?.inDialog && writingRow && (
        <LongTextDialog
          title={dialogLabel}
          readOnly={disabled}
          value={typeof writingRow.cells[writing.key] === "string" ? (writingRow.cells[writing.key] as string) : ""}
          onChange={(value) => onWrite(writing.rowId, writing.key, value)}
          onClose={() => {
            setWriting(null);
            onLeave();
          }}
        />
      )}
    </div>
  );
}
