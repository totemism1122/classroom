"use client";

import { ChevronLeft, ChevronRight, CircleCheck, RotateCcw, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition, type FocusEvent } from "react";
import { seoulMinuteToIso } from "@/lib/time";
import { GuardedLink } from "@/components/shell/guarded-link";
import { TwoPane } from "@/components/shell/two-pane";
import { LongTextDialog } from "@/components/sheets/long-text-dialog";
import { NoteDialog } from "@/components/sheets/note-dialog";
import { cellId } from "@/components/sheets/sheet-grid";
import { TeacherGrid, type TeacherGridRow } from "@/components/sheets/teacher-grid";
import { TeacherImageDialog } from "@/components/sheets/teacher-image-dialog";
import { abortAfter } from "@/lib/abort-after";
import { deleteRequest, getJson, patchJson, postEmpty, postJson } from "@/lib/api-client";
import { formatSeoulDateTime, studentLabel } from "@/lib/format";
import { leaveCount } from "@/lib/leave-guard";
import { TEACHER_WRITES, recordWrite, trackWrite } from "@/lib/student-writes";
import { useHydrated } from "@/lib/use-hydrated";
import { useHistoryGuard, useLeaveGuard } from "@/lib/use-leave-guard";
import { fixedRowIds } from "@/modules/sheets/cells";
import { SCORE_TEXT_MESSAGE, numberText, parseScoreText } from "@/modules/sheets/number-text";
import { teacherChangesSaved } from "@/modules/sheets/teacher-saved";
import { strandedEdits } from "@/modules/sheets/teacher-stranded";
import { LIMITS } from "@/modules/sheets/types";
import type { EntryListItem, TeacherEntry, TeacherNoteView, TeacherTemplateInfo } from "@/modules/sheets/teacher-entries";
import { ConfirmDialog } from "./confirm-dialog";
import { EntryList } from "./entry-list";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./students-panel";
import { BTN, BTN_PRIMARY, INPUT, LABEL } from "./ui";

// 학생 엔트리 보기·채점(이슈 111, ADR 0022 2절 '이슈 111' 판단). 학생 셀은 읽기 전용이고(절대 규칙 4) 교사는 teacherOnly 열·총점·셀 메모만 쓴다.
// teacherOnly 값과 총점은 '저장' 버튼으로 한 번에 보낸다(If-Match). 학생이 그 사이 저장해 409가 오면 current의 version으로 같은 변경을 다시 보낸다.
// 학생이 지운 행에 쓴 편집은 그 행을 「삭제된 행」으로 남겨 보이고, 한 번 알린 뒤에 빼고 저장한다(이슈 366).
// 채점 완료는 저장을 먼저 하고, 재작성 허용은 확인을 거친다. 둘 다 보고 있는 버전을 If-Match로 보내며, 409면 다시 보내지 않고 최신 내용을 보인다.
// 메모는 칸마다 따로 저장한다(엔트리 version과 무관).
// 쓰기의 답이 없거나 5xx면 엔트리를 다시 읽어 처리됐는지 확인한다(이슈 361·363).
// 1024px 이상에서는 왼쪽에 학생 목록을 두고 총점·단추 줄을 아래에 붙인다(ADR 0040 8절). 「저장하고 다음」은 저장에 성공하고
// 그사이 학생이 고치지 않았을 때만 넘어간다. 화상 키보드로 보이는 높이가 줄면 줄을 붙이지 않는다.

const LEAVE_MESSAGE = "저장하지 않은 점수·의견이 사라집니다. 떠날까요?";
const MAX_TRIES = 3;
const LOST_MESSAGE = "그사이 학생이 내용을 바꾸면서 쓰던 행을 지워 저장하지 않았습니다. 「삭제된 행」에 쓴 내용은 저장할 수 없으니 필요하면 옮겨 적어 주세요. 다시 누르면 그 내용을 빼고 저장합니다.";
const UNREAD_MESSAGE = "「삭제된 행」에 쓴 내용을 빼기 전에 최신 내용을 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
const CHANGED_MESSAGE = "다른 곳에서 바뀌었습니다. 내용을 확인한 뒤 다시 눌러 주세요.";
const DROPPED_MESSAGE = "학생이 지운 행에 쓴 내용은 저장하지 않았습니다.";
const RESUBMITTED_MESSAGE = "그사이 다시 제출된 상태입니다. 내용을 확인하고 필요하면 다시 재작성을 허용해 주세요.";
// 쓰기가 도는 동안에는 칸·단추·창이 잠기므로 답이 없어도 풀려야 한다(이슈 361·363). 쓰기와 확인 읽기를 각각 이만큼 기다린다.
const WRITE_WAIT_MS = 15_000;
const RECHECK_WAIT_MS = 10_000;
/** 답을 못 받았거나 5xx면 서버에서는 처리됐을 수 있다 */
const unanswered = (status: number) => status === 0 || status >= 500;

type Props = {
  course: CourseHeader;
  template: TeacherTemplateInfo;
  initial: TeacherEntry;
  /** 왼쪽 목록(현재 명단과 기록이 있는 학생) */
  entries: EntryListItem[];
  /** 같은 템플릿에서 엔트리가 있는 이전·다음 학생(없으면 null) */
  prevHref: string | null;
  nextHref: string | null;
  position: { index: number; total: number };
};

type Edit = { rowId: string; key: string; value: unknown };
/** 앞 채점 화면이 떨어졌다: 다음에 붙는 화면은 학생을 옮겨 온 것이다 */
let cameFromGrading = false;

/** 아래 줄을 붙여도 되는 보이는 높이인가. 화상 키보드가 올라오면(보이는 높이가 창보다 작거나 낮으면) 쓰는 칸을 덮으므로 붙이지 않는다. */
const roomForBar = () => {
  const view = window.visualViewport;
  // 키보드는 innerHeight가 아니라 레이아웃 높이와 견준다(iPadOS는 그동안 innerHeight가 출렁인다). scale은 두 손가락 확대를 뺀다.
  return !view || (view.height >= 500 && view.height * view.scale >= document.documentElement.clientHeight - 120);
};
function subscribeViewport(onChange: () => void) {
  window.addEventListener("resize", onChange);
  window.visualViewport?.addEventListener("resize", onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    window.visualViewport?.removeEventListener("resize", onChange);
  };
}

export function EntryReview({ course, template, initial, entries, prevHref, nextHref, position }: Props) {
  const router = useRouter();
  const hydrated = useHydrated();
  const stick = useSyncExternalStore(subscribeViewport, roomForBar, () => true);
  const [moving, startMove] = useTransition();
  const [entry, setEntry] = useState(initial);
  const [seen, setSeen] = useState(initial);
  const [edits, setEdits] = useState<Map<string, Edit>>(new Map());
  /**
   * unconfirmed: 저장됐는지 확인하지 못한 총점들과 마지막으로 보낸 버전(늦게 처리될 수도 있다). 있는 동안은 바뀐 것으로 두고 보낸다.
   * 저장에 성공하거나 서버 버전이 그보다 오르면(If-Match에 걸려 더는 처리되지 않는다) 푼다.
   */
  const [{ text: score, unconfirmed }, setScore] = useState<{ text: string; unconfirmed: { version: number; values: (number | null)[] } | null }>({ text: numberText(initial.score), unconfirmed: null });
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [rejected, setRejected] = useState<ReadonlySet<string>>(new Set());
  const [reopening, setReopening] = useState(false);
  /** 마감이 지난 학생이라 연장 시각을 함께 받아야 한다(서버가 409 extension_required로 알린다) */
  const [extendUntil, setExtendUntil] = useState<string | null>(null);
  /** 재작성 허용 창 안에 보이는 오류(창이 열려 있는 동안 바깥 안내는 가려진다) */
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [openLong, setOpenLong] = useState<{ rowId: string; key: string } | null>(null);
  const [openImage, setOpenImage] = useState<{ rowId: string; key: string } | null>(null);
  const [openNote, setOpenNote] = useState<{ rowId: string; key: string } | null>(null);
  /** 학생이 지워 저장할 수 없다고 알린 행. 그 행을 다시 고치거나 행이 되살아나면 뺀다 */
  const [told, setTold] = useState<ReadonlySet<string>>(new Set());
  const schema = template.schema;
  /** `from`에 없는 행에 써서 잃게 되는 글이 있는 행(비운 칸만 있으면 잃을 것이 없다) */
  const lostRows = (from: TeacherEntry) => new Set(strandedEdits(schema, from, edits.values()).flatMap((e) => (e.value === null ? [] : [e.rowId])));

  const barRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  /** 「저장하고 다음」이 한 번 멈추며 알린 칸의 안내. 다시 입력하면 비운다 */
  const warned = useRef(new WeakMap<Element, string | null>());
  const titleRef = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    // 학생을 옮기면 누른 링크가 없어져 초점이 body(WebKit은 누른 자리를 감싼 main)로 간다. 화면은 밀지 않고 누구의 화면인지에 둔다.
    if (cameFromGrading && document.activeElement?.matches("body, main")) titleRef.current?.focus({ preventScroll: true });
    cameFromGrading = false;
    return () => {
      mounted.current = false;
      cameFromGrading = true;
    };
  }, []);
  // 키보드가 올라와 줄이 떨어지면 줄 안에서 쓰던 칸이 아래로 내려간다: 보이는 영역 안으로 다시 올린다
  useLayoutEffect(() => {
    const cell = document.activeElement;
    const view = window.visualViewport;
    if (stick || !view || !cell || !barRef.current?.contains(cell)) return;
    // iPadOS는 키보드가 있는 동안 client 좌표가 보이는 영역 기준이다: offsetTop을 더하지 않는다
    const below = cell.getBoundingClientRect().bottom - (view.pageTop - window.scrollY + view.height);
    if (below > 0) window.scrollBy(0, below + 4);
  }, [stick]);

  /** 서버에서 받은 내용을 반영한다. 고치지 않은 총점은 따라 바꾼다(옛 총점이 고친 것으로 남아 남의 점수를 덮지 않게). `from`은 지금 보이는 내용. */
  const adopt = (from: TeacherEntry, next: TeacherEntry) => {
    setEntry(next);
    setTold((prev) => {
      const lost = lostRows(next);
      return new Set([...prev].filter((id) => lost.has(id)));
    });
    setScore((s) => {
      if (s.unconfirmed && next.version <= s.unconfirmed.version) return s;
      const ours = s.unconfirmed?.values.includes(next.score); // 확인하지 못한 저장이 들어간 것이다: 그 뒤에 되돌린 총점을 지킨다
      return { text: !ours && parseScoreText(s.text) === from.score ? numberText(next.score) : s.text, unconfirmed: null };
    });
  };
  // 다시 읽은 내용(RefreshStaleRead)을 받는다. 저장하지 않은 편집과 고친 총점은 남긴다.
  if (seen !== initial) {
    setSeen(initial);
    if (initial.version >= entry.version) adopt(entry, initial);
  }

  const entryUrl = `/api/admin/courses/${course.id}/entries/${entry.id}`;
  const listHref = `/admin/courses/${course.id}/templates/${template.id}/entries`;
  const write = <T extends { ok: boolean; code?: string | null }>(request: Promise<T>) => trackWrite(TEACHER_WRITES, course.id, request);
  const columns = useMemo(() => schema.columns.filter((c) => !c.hidden), [schema]);
  const scoreValue = parseScoreText(score);
  const scoreChanged = scoreValue !== undefined && (unconfirmed !== null || scoreValue !== entry.score);
  const dirty = edits.size > 0 || unconfirmed !== null || scoreChanged;
  const disabled = template.readOnly || busy || moving || !hydrated;
  useLeaveGuard(dirty ? LEAVE_MESSAGE : null);
  useHistoryGuard(dirty ? LEAVE_MESSAGE : null);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  const rows = useMemo<TeacherGridRow[]>(() => {
    const byId = new Map(entry.data.rows.map((r) => [r.id, r.cells]));
    const fixed = fixedRowIds(schema);
    const live = (fixed ?? entry.data.rows.map((r) => r.id)).map((id, i) => ({ id, number: String(i + 1), removed: false, cells: byId.get(id) ?? {} }));
    const removed = (id: string, gone: boolean) => ({ id, number: "삭제된 행", removed: true, gone, cells: {} });
    // 저장할 곳 없는 글도 옮겨 적을 수 있게 남긴다. 긴 글 창이 열린 행은 글을 비워도 남긴다.
    const stranded = strandedEdits(schema, entry, edits.values()).filter((e) => e.value !== null || e.rowId === openLong?.rowId);
    return [...live, ...entry.removedRows.map((id) => removed(id, false)), ...[...new Set(stranded.map((e) => e.rowId))].map((id) => removed(id, true))];
  }, [entry, schema, edits, openLong]);

  const teacherValue = (rowId: string, key: string): unknown => {
    const edit = edits.get(cellId(rowId, key));
    return edit ? edit.value : entry.teacher.cells[rowId]?.[key];
  };
  const onTeacherChange = (rowId: string, key: string, value: unknown) => {
    setTold((prev) => (prev.has(rowId) ? new Set([...prev].filter((id) => id !== rowId)) : prev));
    setEdits((prev) => new Map(prev).set(cellId(rowId, key), { rowId, key, value }));
    setRejected((prev) => (prev.has(cellId(rowId, key)) ? new Set([...prev].filter((id) => id !== cellId(rowId, key))) : prev));
  };
  const notes = useMemo(() => new Map(entry.notes.map((n) => [cellId(n.rowId, n.key), n.body])), [entry.notes]);

  const reread = () => getJson<{ entry: TeacherEntry }>(entryUrl, { signal: abortAfter(RECHECK_WAIT_MS) });
  /**
   * 답을 못 받은 쓰기를 다시 읽어 확인한다(이슈 361·363). 처리됐으면 problem이 null이고, 아니면 보일 문구(unsaved, 읽지 못했으면 unknown)다.
   * fresh는 읽은 내용(읽지 못했으면 null).
   */
  const confirmWrite = async (done: (fresh: TeacherEntry) => boolean, unsaved: string, unknown: string): Promise<{ problem: null; fresh: TeacherEntry } | { problem: string; fresh: TeacherEntry | null }> => {
    const res = await reread();
    if (!res.ok) return { problem: (res.status !== 0 && res.message) || unknown, fresh: null }; // 로그인이 끝났으면 그 안내가 온다
    const fresh = res.data.entry;
    if (!done(fresh)) return { problem: unsaved, fresh };
    recordWrite(TEACHER_WRITES, course.id);
    return { problem: null, fresh };
  };

  /**
   * 저장: 바뀐 teacherOnly 셀·총점을 보낸다. 409(학생이 그사이 저장)면 current 위에 같은 변경을 다시 보낸다.
   * 학생이 지운 행의 편집은 처음에는 알리고 멈추며, 알린 뒤에는 빼고 보낸다.
   * 성공하면 저장된 엔트리와 그사이 바뀌었는지, 뺀 글이 있으면 덧붙일 안내와 보낸 것이 있었는지(sent), 실패하면 null.
   */
  const save = async (): Promise<{ entry: TeacherEntry; conflicted: boolean; note: string; sent: boolean } | null> => {
    setBusy(true);
    setMessage(null);
    const sentScore = scoreChanged ? scoreValue : undefined;
    const saved = (next: TeacherEntry, conflicted: boolean, dropped: boolean, sent = true) => {
      setEntry(next);
      setScore({ text: numberText(next.score), unconfirmed: null });
      setEdits(new Map());
      setRejected(new Set());
      setBusy(false);
      const note = dropped ? ` ${DROPPED_MESSAGE}` : "";
      ok(sent || !dropped ? `저장했습니다.${note}` : DROPPED_MESSAGE);
      return { entry: next, conflicted, note, sent };
    };
    const failed = (text: string) => {
      setBusy(false);
      fail(text);
      return null;
    };
    let base = entry;
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const lost = lostRows(base);
      if ([...lost].some((id) => !told.has(id))) {
        setTold(lost);
        setRejected(new Set()); // 앞선 거부의 강조가 남지 않게
        return failed(LOST_MESSAGE);
      }
      const stranded = new Set(strandedEdits(schema, base, edits.values()));
      const cells = [...edits.values()].filter((e) => !stranded.has(e));
      const body: { cells?: Edit[]; score?: number | null } = {};
      if (cells.length > 0) body.cells = cells;
      if (sentScore !== undefined) body.score = sentScore;
      if (cells.length === 0 && sentScore === undefined) {
        // 서버는 빈 본문을 거부하므로 보내지 않고 비운다
        if (lost.size === 0) return saved(base, attempt > 0, false, false);
        // 쓴 글을 비우기 전에 다시 읽는다: 알린 뒤 학생이 행을 되살렸으면 그 위에서 이어 저장한다
        const read = await reread();
        if (!read.ok) return failed((read.status !== 0 && read.message) || UNREAD_MESSAGE); // 로그인이 끝났으면 그 안내가 온다
        const fresh = read.data.entry;
        if (lostRows(fresh).size === lost.size) return saved(fresh, attempt > 0 || fresh.version !== base.version, true, false);
        adopt(base, fresh);
        base = fresh;
        continue;
      }
      const res = await write(patchJson<{ entry: TeacherEntry }>(entryUrl, body, { headers: { "If-Match": `"${base.version}"` }, signal: abortAfter(WRITE_WAIT_MS) }));
      if (res.ok) return saved(res.data.entry, attempt > 0, lost.size > 0);
      let current = res.code === "version_conflict" ? (res.extra?.current as TeacherEntry | undefined) : undefined;
      if (res.status === 400) {
        // 행 검사가 버전 검사보다 먼저라(ADR 0022 3절) 학생이 행을 지웠으면 409가 아니라 400이 온다
        const read = await reread();
        // 값만 거부된 것이면 읽은 내용을 반영하지 않는다: 다음 저장이 409를 받아야 그사이의 수정을 알린다
        if (read.ok && strandedEdits(schema, read.data.entry, cells).length > 0) current = read.data.entry;
      }
      if (current) {
        adopt(base, current); // 학생이 그사이 저장했다: 최신 학생 내용을 보이고 같은 변경을 다시 보낸다
        // 확인하지 못해 보낸 총점(고친 것이 아니다)인데 서버 총점을 다른 곳에서 바꿨으면 덮지 않는다
        if (unconfirmed && body.score === base.score && current.score !== base.score && !unconfirmed.values.includes(current.score)) {
          return failed("다른 곳에서 총점이 바뀌어 저장하지 않았습니다. 바뀐 총점을 확인해 주세요.");
        }
        base = current;
        continue;
      }
      const unsaved = res.message ?? "저장하지 못했습니다. 다시 시도해 주세요.";
      if (unanswered(res.status)) {
        const check = await confirmWrite((fresh) => teacherChangesSaved(fresh, body), unsaved, "저장됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
        if (check.problem !== null) {
          const { score: sent } = body;
          if (sent !== undefined) setScore((s) => ({ ...s, unconfirmed: { version: base.version, values: [...(s.unconfirmed?.values ?? []), sent] } }));
          return failed(check.problem);
        }
        // 우리 저장은 버전을 하나만 올리고, 보낸 값이 이미 같았으면 올리지 않는다: 더 올랐으면 그사이 학생이 고쳤다
        const ours = teacherChangesSaved(base, body) ? base.version : base.version + 1;
        return saved(check.fresh, attempt > 0 || check.fresh.version > ours, lost.size > 0);
      }
      if (res.status === 400) setRejected(new Set(cells.map((c) => cellId(c.rowId, c.key)))); // 서버가 값을 거부했다: 어느 칸인지 알려 주지 않으므로 보낸 칸을 모두 강조한다
      return failed(unsaved);
    }
    return failed("다른 곳에서 계속 바뀌어 저장하지 못했습니다. 잠시 뒤에 다시 저장해 주세요.");
  };

  const gradeLabel = template.observation ? "기록 완료" : "채점 완료";
  const grade = async () => {
    let base = entry;
    let note = "";
    if (dirty) {
      const saved = await save();
      if (!saved) return;
      ({ entry: base, note } = saved);
      // 저장한 것 없이 최신 내용만 받아 왔다: 보지 못한 내용으로 완료하지 않는다
      if (saved.conflicted && !saved.sent) return fail(CHANGED_MESSAGE + note);
    }
    setBusy(true);
    const res = await write(postEmpty<{ entry: TeacherEntry }>(`${entryUrl}/grade`, { headers: { "If-Match": `"${base.version}"` }, signal: abortAfter(WRITE_WAIT_MS) }));
    const graded = (next: TeacherEntry) => {
      setBusy(false);
      adopt(base, next);
      ok((template.observation ? "기록 완료로 바꿨습니다." : "채점 완료로 바꿨습니다. 학생 화면에서 메모를 볼 수 있습니다.") + note);
    };
    if (res.ok) return graded(res.data.entry);
    const unsaved = res.message ?? "채점 완료로 바꾸지 못했습니다. 다시 시도해 주세요.";
    // not_gradable은 앞서 답을 못 받은 완료가 이미 처리된 경우일 수 있다
    if (unanswered(res.status) || res.code === "not_gradable") {
      const check = await confirmWrite((fresh) => fresh.status === "graded", unsaved, `${gradeLabel}됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.`);
      if (check.problem === null) return graded(check.fresh);
      setBusy(false);
      if (res.code === "not_gradable" && check.fresh) adopt(base, check.fresh); // 그사이 상태가 바뀌었다
      return fail(check.problem + note);
    }
    setBusy(false);
    const current = res.code === "version_conflict" ? (res.extra?.current as TeacherEntry | undefined) : undefined;
    if (current) adopt(base, current);
    fail((res.code === "version_conflict" ? CHANGED_MESSAGE : unsaved) + note);
  };

  // 메모 창은 그 칸이 있을 때만 그려진다(다시 읽은 내용에서 행이 없어질 수 있다)
  const noteTarget = openNote ? columns.find((c) => c.key === openNote.key) : undefined;
  const noteRow = openNote ? rows.find((r) => r.id === openNote.rowId) : undefined;

  const saveAndNext = async () => {
    if (noteTarget && noteRow) return; // 쓰던 메모가 사라진다
    // 칸의 안내(범위 밖 값, 되돌린 값)는 한 번 알리고 멈춘다. 서버가 거부해 강조만 된 칸은 저장이 다시 알린다.
    const unseen = [...gridRef.current!.querySelectorAll('[role="alert"]')].filter((alert) => warned.current.get(alert) !== alert.textContent);
    if (unseen.length > 0) {
      for (const alert of unseen) warned.current.set(alert, alert.textContent);
      return fail("표에 고칠 칸이 있어 넘어가지 않았습니다. 칸을 확인한 뒤 다시 눌러 주세요.");
    }
    const leavesBefore = leaveCount();
    if (dirty) {
      const saved = await save();
      if (!saved) return;
      if (saved.conflicted) return ok(`${saved.sent ? "저장했습니다. " : ""}그사이 학생이 내용을 바꿨습니다. 확인한 뒤 넘어가 주세요.${saved.note}`);
    }
    // 저장을 기다리는 동안 다른 곳으로 가기로 했으면 따라가지 않는다
    if (mounted.current && leaveCount() === leavesBefore) startMove(() => router.push(nextHref!));
  };

  const reopen = async () => {
    setBusy(true);
    const before = entry.reopenedAt;
    const until = extendUntil ? seoulMinuteToIso(extendUntil) : null;
    const options = { headers: { "If-Match": `"${entry.version}"` }, signal: abortAfter(WRITE_WAIT_MS) };
    const res = await write(until ? postJson(`${entryUrl}/reopen`, { extendUntil: until }, options) : postEmpty(`${entryUrl}/reopen`, options));
    /** 창을 닫고 읽은 내용을 보인다 */
    const close = (fresh: TeacherEntry | null) => {
      setBusy(false);
      setReopening(false);
      if (fresh) adopt(entry, fresh);
    };
    const reopened = "재작성을 허용했습니다. 학생이 다시 고칠 수 있습니다.";
    /** 남이 다시 열고 학생이 또 제출한 것만 '다시 제출'이다. 그 밖의 변화(다시 채점 완료 등)는 바뀌었다고만 알린다 */
    const changed = (fresh: TeacherEntry) => (fresh.status === "submitted" && fresh.reopenedAt !== before ? RESUBMITTED_MESSAGE : CHANGED_MESSAGE);
    if (res.ok) {
      const read = await reread();
      close(read.ok ? read.data.entry : null);
      if (read.ok) return ok(reopened);
      return ok(`재작성을 허용했습니다. 화면을 다시 읽지 못했으니 ${dirty ? "저장하지 않은 입력을 먼저 저장한 뒤 " : ""}새로 고쳐 주세요.`);
    }
    if (res.code === "version_conflict") {
      // 보지 못한 점수·채점 완료를 풀지 않는다: 다시 보내지 않고 최신 내용을 보인 뒤 다시 누르게 한다
      const current = res.extra?.current as TeacherEntry | undefined;
      close(current ?? null);
      return fail(current ? changed(current) : CHANGED_MESSAGE);
    }
    if (unanswered(res.status) || res.code === "not_reopenable") {
      // 지금 임시저장이면 허용된 것이다. not_reopenable은 앞선 요청이 처리된 경우일 수 있다.
      const check = await confirmWrite((e) => e.status === "draft", res.message ?? "재작성을 허용하지 못했습니다. 다시 시도해 주세요.", "재작성이 허용됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
      if (check.problem === null) {
        close(check.fresh);
        // 먼저 간 요청이 처리했으면 이번에 보낸 연장 시각은 쓰이지 않았다
        const { dueAt } = check.fresh;
        if (until && dueAt && Date.parse(dueAt) !== Date.parse(until)) return fail(`재작성은 이미 허용돼 있습니다. 지금 마감은 ${formatSeoulDateTime(dueAt)}이며, 방금 정한 연장 시각으로 바뀌지 않았습니다.`);
        return ok(reopened);
      }
      if (check.fresh && check.fresh.reopenedAt !== before) {
        recordWrite(TEACHER_WRITES, course.id);
        close(check.fresh);
        return fail(changed(check.fresh));
      }
      setBusy(false);
      return setReopenError(check.problem);
    }
    setBusy(false);
    if (res.code === "extension_required") {
      setReopenError(extendUntil ? "아직 오지 않은 시각으로 정해 주세요." : null);
      return setExtendUntil(extendUntil ?? "");
    }
    return setReopenError(res.message ?? "재작성을 허용하지 못했습니다. 다시 시도해 주세요.");
  };

  /** 답을 못 받은 메모 쓰기를 확인한다: 메모만 받아 온다(점수·교사 열·버전·학생 내용은 그대로). 처리됐으면 null, 아니면 보일 문구. */
  const recheckNotes = async (done: (notes: TeacherNoteView[]) => boolean, unsaved: string, unknown: string): Promise<string | null> => {
    const { problem, fresh } = await confirmWrite((e) => done(e.notes), unsaved, unknown);
    if (fresh) setEntry((e) => ({ ...e, notes: fresh.notes }));
    return problem;
  };
  const saveNote = (target: { rowId: string; key: string }) => async (body: string): Promise<string | null> => {
    const res = await write(postJson<{ note: TeacherNoteView }>(`${entryUrl}/notes`, { rowId: target.rowId, key: target.key, body }, abortAfter(WRITE_WAIT_MS)));
    if (res.ok) {
      // 메모는 칸마다 하나다: id가 아니라 칸으로 바꿔 넣는다(서버에서 지워졌던 칸이면 새 id가 온다)
      setEntry((e) => ({ ...e, notes: [...e.notes.filter((n) => n.rowId !== target.rowId || n.key !== target.key), res.data.note] }));
      return null;
    }
    const unsaved = res.message ?? "메모를 저장하지 못했습니다. 다시 시도해 주세요.";
    if (!unanswered(res.status)) return unsaved;
    // 서버는 본문을 다듬지 않고 저장한다: 같은 글이면 저장된 것이다
    return recheckNotes((notes) => notes.some((n) => n.rowId === target.rowId && n.key === target.key && n.body === body), unsaved, "메모가 저장됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
  };
  const deleteNote = (noteId: string) => async (): Promise<string | null> => {
    const res = await write(deleteRequest(`${entryUrl}/notes/${noteId}`, { signal: abortAfter(WRITE_WAIT_MS) }));
    if (res.ok) {
      setEntry((e) => ({ ...e, notes: e.notes.filter((n) => n.id !== noteId) }));
      return null;
    }
    const unsaved = res.message ?? "메모를 지우지 못했습니다. 다시 시도해 주세요.";
    // 403은 앞서 답을 못 받은 지우기가 이미 지운 경우일 수 있다
    if (!unanswered(res.status) && res.status !== 403) return unsaved;
    const unknown = res.status === 403 ? unsaved : "메모가 지워졌는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
    return recheckNotes((notes) => !notes.some((n) => n.id === noteId), unsaved, unknown);
  };

  const canGrade = entry.status === "submitted" || (template.observation && entry.status !== "graded");
  const canReopen = entry.status === "submitted" || entry.status === "graded";
  const moved = entry.student.movedAway;

  const longTarget = openLong ? columns.find((c) => c.key === openLong.key) : undefined;
  const longRow = openLong ? rows.find((r) => r.id === openLong.rowId) : undefined;
  const longTitle = longTarget && longRow ? `${longRow.number}${longRow.removed ? "" : "번째 행"} ${longTarget.label}` : "";
  const noteOf: TeacherNoteView | undefined = openNote ? entry.notes.find((n) => n.rowId === openNote.rowId && n.key === openNote.key) : undefined;
  const imageRow = openImage ? rows.find((r) => r.id === openImage.rowId) : undefined;
  const imageColumn = openImage ? columns.find((c) => c.key === openImage.key) : undefined;

  // 지금 학생의 목록 줄은 이 화면에서 쓴 값을 바로 보인다
  const listed = entries.map((e) => (e.entryId === entry.id ? { ...e, label: entry.label, score: entry.score } : e));
  // 초점을 받은 칸이 표 상자나 붙은 아래 줄에 가리면 그만큼 상자·페이지를 민다
  const revealCell = (event: FocusEvent) => {
    const cell = event.target as HTMLElement;
    // 눌러서 생긴 초점(표를 감싼 상자, 단추)은 따라가지 않는다: 누르는 중에 밀리면 누름이 사라진다(bottom-notices와 같은 기준).
    if (!gridRef.current?.contains(cell) || !cell.closest("td") || !cell.matches(':focus-visible, input[type="date"]')) return;
    requestAnimationFrame(() => {
      // Linux WebKit은 초점을 줄 때 입력칸 상자가 아니라 글자 줄까지만 표 상자를 밀어 칸 아래가 잘린다
      const box = cell.closest("table")!.parentElement!;
      const cut = cell.getBoundingClientRect().bottom - (box.getBoundingClientRect().top + box.clientTop + box.clientHeight);
      if (cut > 0) box.scrollTop += Math.ceil(cut);
      const bar = barRef.current;
      if (!bar || getComputedStyle(bar).position !== "sticky") return;
      const hidden = cell.getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
      if (hidden > 0) window.scrollBy(0, hidden + 4);
    });
  };

  return (
    <TwoPane list={<EntryList base={listHref} entries={listed} currentId={entry.id} />} narrow="content" selected={entry.id} scrollKey={`grade:${template.id}`}>
      <div onFocus={revealCell}>
        <p className="flex flex-wrap items-center gap-x-2">
          <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
            강좌 목록
          </GuardedLink>
          <span aria-hidden>/</span>
          <GuardedLink href={listHref} className="inline-flex min-h-touch items-center text-accent underline">
            전체 표
          </GuardedLink>
        </p>

        <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 ref={titleRef} tabIndex={-1} className="break-words text-2xl font-semibold outline-none" data-testid="entry-title">
              {studentLabel(entry.student)} · {template.title}
            </h1>
            <p className="mt-1 text-fg-muted" data-testid="entry-status">
              <span data-testid="status-label" className="font-semibold text-fg">{entry.label}</span>
              {" · "}버전 {entry.version} · 마지막 저장 {formatSeoulDateTime(entry.lastSavedAt)}
              {entry.submittedAt && !template.observation && ` · 제출 ${formatSeoulDateTime(entry.submittedAt)}`}
              {entry.gradedAt && ` · ${template.observation ? "기록 완료" : "채점"} ${formatSeoulDateTime(entry.gradedAt)}`}
            </p>
          </div>
          <nav aria-label="학생 이동" className="flex flex-wrap items-center gap-2">
            {prevHref ? (
              <GuardedLink href={prevHref} className={BTN} aria-label="이전 학생">
                <ChevronLeft aria-hidden className="size-5" />
                이전
              </GuardedLink>
            ) : (
              <span aria-hidden className={`${BTN} opacity-50`}>
                <ChevronLeft aria-hidden className="size-5" />
                이전
              </span>
            )}
            <span className="text-fg-muted" data-testid="entry-position">
              {position.index} / {position.total}
            </span>
            {nextHref ? (
              <GuardedLink href={nextHref} className={BTN} aria-label="다음 학생">
                다음
                <ChevronRight aria-hidden className="size-5" />
              </GuardedLink>
            ) : (
              <span aria-hidden className={`${BTN} opacity-50`}>
                다음
                <ChevronRight aria-hidden className="size-5" />
              </span>
            )}
          </nav>
        </div>

        {template.readOnly && (
          <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
            읽기 전용 학년도입니다. 기록을 볼 수만 있고 점수·의견·메모를 쓰거나 채점할 수 없습니다.
          </p>
        )}
        {moved && (
          <p role="status" data-testid="moved-note" className="mt-4 rounded border border-line bg-bg-subtle p-3">
            이 학생은 다른 강좌로 이동했습니다. 이 기록은 이 강좌의 템플릿에 그대로 남아 있습니다.
          </p>
        )}
        {entry.student.inactive && !moved && (
          <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
            비활성 학생입니다. 기록은 그대로 남아 있습니다.
          </p>
        )}
        {entry.status === "draft" && !template.observation && template.mode === "assessment" && (
          <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
            학생이 아직 제출하지 않은 기록입니다(임시저장). 점수·의견·메모는 미리 적어 둘 수 있지만 학생이 제출하기 전에는 채점 완료로 바꿀 수 없고, 학생에게는 보이지 않습니다.
          </p>
        )}
        {template.mode === "portfolio" && (
          <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
            포트폴리오는 제출 없이 쌓아 가므로 채점 완료가 없습니다. 메모는 쓰자마자 학생에게 보입니다.
          </p>
        )}

        <div ref={gridRef} className="mt-4" onInput={() => (warned.current = new WeakMap())}>
          <TeacherGrid
            columns={columns}
            rows={rows}
            teacherValue={teacherValue}
            notes={notes}
            rejected={rejected}
            disabled={disabled}
            notesLocked={busy || moving}
            onTeacherChange={onTeacherChange}
            onOpenLong={(rowId, key) => setOpenLong({ rowId, key })}
            onOpenImage={(rowId, key) => setOpenImage({ rowId, key })}
            onOpenNote={(rowId, key) => setOpenNote({ rowId, key })}
          />
          {rows.length === 0 && <p className="mt-2 rounded border border-line bg-bg-subtle p-3 text-fg-muted">학생이 아직 행을 쓰지 않았습니다.</p>}
        </div>

        <div ref={barRef} data-testid="grade-bar" className={`z-10 mt-4 border-t border-line-strong bg-bg py-2 print:static ${stick ? "lg:sticky lg:bottom-0" : ""}`}>
          <PanelMessage message={message} />
          <section className="mt-2 flex flex-wrap items-center gap-2" aria-label="총점 입력">
            <label className="flex items-center gap-2">
              <span className={LABEL}>총점</span>
              <input
                aria-label="총점"
                inputMode="decimal"
                value={score}
                disabled={disabled}
                aria-invalid={scoreValue === undefined || undefined}
                onChange={(e) => setScore((s) => ({ ...s, text: e.target.value }))}
                className={`${INPUT} w-24`}
              />
            </label>
            {nextHref && (
              <button
                type="button"
                disabled={disabled || scoreValue === undefined}
                onClick={() => void saveAndNext()}
                className={BTN_PRIMARY}
              >
                <Save aria-hidden className="size-5" />
                저장하고 다음
              </button>
            )}
            <button type="button" disabled={disabled || !dirty || scoreValue === undefined} onClick={() => void save()} className={nextHref ? BTN : BTN_PRIMARY}>
              {!nextHref && <Save aria-hidden className="size-5" />}
              저장
            </button>
            <button type="button" disabled={disabled || !canGrade || scoreValue === undefined} onClick={() => void grade()} className={BTN}>
              <CircleCheck aria-hidden className="size-5" />
              {gradeLabel}
            </button>
            <button type="button" disabled={disabled || !canReopen} onClick={() => {
                setExtendUntil(null);
                setReopenError(null);
                setReopening(true);
              }} className={BTN}>
              <RotateCcw aria-hidden className="size-5" />
              재작성 허용
            </button>
          </section>
          {scoreValue === undefined && (
            <p role="alert" className="mt-1 text-danger">
              {SCORE_TEXT_MESSAGE}
            </p>
          )}
          <p className="mt-1 text-head font-normal text-fg-muted">
            {dirty && <span className="mr-2 text-fg">저장하지 않은 변경이 있습니다.</span>}
            <span>총점과 교사 전용 열은 학생에게 보이지 않습니다. 0~{LIMITS.scoreMax}, 소수 둘째 자리까지.</span>
          </p>
        </div>
      </div>

      <ConfirmDialog open={reopening} title="재작성을 허용할까요?" confirmLabel="재작성 허용" pending={busy} confirmDisabled={extendUntil === ""} onConfirm={() => void reopen()} onCancel={() => setReopening(false)}>
        <p>학생이 다시 고치고 제출할 수 있게 됩니다. 학생이 쓴 내용·총점·교사 의견은 그대로 남고, 다시 {gradeLabel}이 되기 전까지 학생에게 메모가 보이지 않습니다.</p>
        {entry.dueAt && <p data-testid="reopen-due">지금 적용되는 마감: {formatSeoulDateTime(entry.dueAt)}</p>}
        {extendUntil !== null && (
          <label className="flex flex-col gap-1">
            <span>이 학생은 마감이 지났습니다. 언제까지 다시 쓸 수 있게 할까요?(한국 시각)</span>
            <input type="datetime-local" aria-label="연장 시각" value={extendUntil} onChange={(e) => setExtendUntil(e.target.value)} className={INPUT} />
          </label>
        )}
        {reopenError && (
          <p role="alert" data-testid="reopen-error" className="text-danger">
            {reopenError}
          </p>
        )}
        {dirty && <p className="text-danger">저장하지 않은 변경은 재작성을 허용해도 그대로 남아 있으니 저장해 주세요.</p>}
      </ConfirmDialog>

      {openLong && longTarget && longRow && (
        <LongTextDialog
          title={longTitle}
          value={String((longTarget.teacherOnly ? teacherValue(openLong.rowId, openLong.key) : longRow.cells[openLong.key]) ?? "")}
          readOnly={!longTarget.teacherOnly || disabled}
          onChange={(value) => onTeacherChange(openLong.rowId, openLong.key, value)}
          onClose={() => setOpenLong(null)}
        />
      )}
      {openImage && imageRow && imageColumn && (
        <TeacherImageDialog
          title={`${imageRow.number}${imageRow.removed ? "" : "번째 행"} ${imageColumn.label}`}
          courseId={course.id}
          entryId={entry.id}
          photos={entry.attachments.filter((a) => a.rowId === openImage.rowId && a.key === openImage.key)}
          onClose={() => setOpenImage(null)}
        />
      )}
      {openNote && noteTarget && noteRow && (
        <NoteDialog
          mode="edit"
          title={`${noteRow.number}${noteRow.removed ? "" : "번째 행"} ${noteTarget.label}: 메모`}
          note={noteOf ? { body: noteOf.body, updatedAt: noteOf.updatedAt } : null}
          disabled={template.readOnly}
          onSave={saveNote(openNote)}
          onDelete={noteOf ? deleteNote(noteOf.id) : async () => null}
          onClose={() => setOpenNote(null)}
        />
      )}
    </TwoPane>
  );
}
