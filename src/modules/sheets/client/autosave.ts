// 학생 그리드의 자동 저장(ADR 0022 2·3절). UI와 분리된 상태 기계: 네트워크(SaveTransport)·보관(PendingStore)·시계를 주입받아 시험한다.
//
// 규칙
// - 변경 2초 뒤(마지막 변경 기준) 또는 셀 이탈(blur) 때 바뀐 셀만 보낸다. 첫 저장(엔트리 없음)은 POST, 이후는 PATCH(If-Match = 확인한 버전).
// - 변경은 보내기 전에 이 기기에도 보관한다(오프라인 보관, 결정 J). 새로고침·탭 닫기·네트워크 실패에서 잃지 않게 하려는 것이고, 서버가 확인하면 지운다.
// - 409 version_conflict: current를 새 기준으로 삼고 자기 변경(보낸 것+그 사이 쓴 것)을 그 위에 다시 적용해 바로 다시 보낸다. 3번 연속이면 멈추고 conflict 상태로
//   두며 보관분은 지우지 않는다. 409 template_stale(첫 저장 중 템플릿이 바뀜): 템플릿을 다시 읽고 재시도(최대 2번).
// - 423 deadline_passed(ADR 0027 6절): closed에 마감 문구, 보관분에 표시를 남기고 다시 보내지 않는다. 서버가 마감 전(duePassed: false)이라고 할 때만 본다:
//   서버 버전이 baseVersion과 같으면 자동으로 보내고, 다르면(자동 전송의 409 포함) 학생이 올리기·버리기를 고른다(choice).
//   묻지 못하면 offline(15초마다 다시 묻기), 로그인이 끝났으면 offline(되풀이해 묻지 않음), 과제가 목록에 없으면(탭 닫힘·게시 취소·보관) 마감 문구로 두고 다시 열리거나 화면으로 돌아올 때만 묻고,
//   세션의 학생이 바뀌었으면 멈춘다. 선택 화면에서는 묻지 못해도·목록에 없어도 선택 설명을 그대로 둔다.
// - 네트워크 실패·5xx·401은 offline(보관 유지, 15초마다·온라인 복귀 때 재시도). 423·게시 취소·읽기 전용 409·그 밖의 403은 closed(보관 유지, 멈춤, 다시 열리면 보낸다. 사용자 결정 O).
//   엔트리가 이미 제출·채점된 경우(403 entry_locked·current의 상태)에만 locked로 두고 보관분을 버리며 몇 개를 버렸는지 알린다.
//   셀 값 오류 400·403 teacher_only_column은 템플릿이 바뀐 것으로 보고 revalidate로 무효 셀만 떼어 내(사용자 결정 P) 나머지를 보낸다.
//   400 invalid_attachment·invalid_problem_ref는 본문의 invalid 목록이 가리키는 사진·문항 셀 변경만 떼고 나머지를 보낸다.
//   저장 요청과 마감 확인은 20초 안에 답이 없으면 끊고 네트워크 실패와 같이 다룬다. 서버가 늦게 처리했으면 다시 보낸 것이 409를 받고, 보낸 값(sent)이라 묻지 않는다.
//   409 session_changed(다른 탭에서 학생이 바뀜)는 저장기를 멈추고 보관분은 지우지 않는다(ADR 0022 M1). 그 밖의 400·413은 rejected(보관 유지, 다음 변경 때 다시 시도).
// - 시스템은 제출하지 않는다. 제출은 UI가 따로 부른다.

import { applyChanges, changesNothing, countChanges, emptyChanges, isEmptyChanges, mergeChanges, sameCell, addSent, removeAttachmentIds, removeProblemRefs, toBody, type ChangeBody, type PendingChanges, type RowData, type SentValues } from "./changes";
import { pendingKey, type PendingRecord, type PendingStore } from "./offline-store";

export type EntryStatus = "empty" | "draft" | "submitted" | "graded";

/** 서버가 확인한 엔트리. id가 null이면 아직 저장한 적 없다(version 0의 empty). */
export type Confirmed = { id: string | null; version: number; status: EntryStatus; submittedAt?: string | null; rows: RowData[] };

export type SendResult =
  | { kind: "ok"; entry: Confirmed }
  | { kind: "conflict"; current: Confirmed }
  | { kind: "template_stale" }
  | { kind: "closed"; message: string }
  | { kind: "deadline"; message: string }
  | { kind: "locked"; message: string }
  | { kind: "invalid_cells"; message: string }
  /** 셀에 넣은 사진 id가 서버에 없거나 이 칸의 것이 아니다(오래된 첨부를 worker가 정리한 뒤 등). ids만 떼어 내고 나머지를 보낸다. */
  | { kind: "invalid_attachments"; ids: string[]; message: string }
  /** 셀에 고른 문항이 비공개가 되었거나 지워졌다(고르는 사이·오래된 보관분). ids를 가리키는 셀 변경만 떼어 내고 나머지를 보낸다. */
  | { kind: "invalid_problems"; ids: string[]; message: string }
  | { kind: "session_changed"; message: string }
  | { kind: "rejected"; message: string }
  | { kind: "offline"; message: string };

export interface SaveTransport {
  createFirst(templateId: string, body: ChangeBody, signal?: AbortSignal): Promise<SendResult>;
  patch(entryId: string, version: number, body: ChangeBody, signal?: AbortSignal): Promise<SendResult>;
}

export type SaveState = "saved" | "dirty" | "saving" | "offline" | "conflict" | "closed" | "locked" | "rejected" | "session_changed" | "elsewhere";

/** 템플릿이 바뀌어 맞지 않게 된 미전송 값(사용자 결정 P). 화면이 잠깐 보여 준 뒤 버린다. */
export type DroppedValue = { rowId: string; key: string; label: string; text: string; reason: string; /** 사진 칸이면 "photo", 문항 칸이면 "problem"(화면이 따로 안내한다) */ kind?: "photo" | "problem" };
export type Revalidated = { changes: PendingChanges; dropped: DroppedValue[] };

export type SaveSnapshot = {
  state: SaveState;
  /** 사용자에게 보일 안내(없으면 null) */
  message: string | null;
  entry: Pick<Confirmed, "id" | "version" | "status" | "submittedAt">;
  /** 서버가 확인한 행 위에 아직 보내지 않은 변경을 올린 화면용 행들 */
  rows: RowData[];
  /** 서버가 아직 확인하지 않은 변경 수 */
  unsaved: boolean;
  /** 쓸 수 없는 상태(제출·채점됨, 다른 학생으로 로그인됨) */
  readOnly: boolean;
  /** 보관분을 버렸다는 알림(제출·채점된 엔트리라 보내지 못한 변경을 버림) */
  notice: string | null;
  /** 템플릿이 바뀌어 저장하지 못하고 떼어 낸 것. 글·값은 학생이 닫을 때까지, 사진·문항 칸의 안내는 잠깐 보인다 */
  dropped: DroppedValue[];
  /** 떼어 낸 글을 기기에 두지 못했다(화면을 벗어나면 사라진다) */
  lostUnsaved: boolean;
  /** 서버가 확인하지 않은 글이 있는데 이 기기에 두었다고 말할 수 없다(보관소 없음·마지막 쓰기 실패) */
  unstored: boolean;
  /** 떼어 낸 글 중 가장 먼저 떼어 낸 시각(ms) */
  lostSince?: number;
  /** 마감에 거부됐던 보관분과 서버 내용이 달라 학생이 올리기·버리기를 골라야 한다 */
  choice: boolean;
};

/** 마감 전인지 서버에 물은 결과. missing은 과제가 목록에 없음, unauthorized는 로그인이 끝남, unreachable은 묻지 못함. */
export type DeadlineCheck = { kind: "found"; entry: Confirmed; duePassed: boolean } | { kind: "missing" } | { kind: "session_changed" } | { kind: "unauthorized" } | { kind: "unreachable" };

export type AutosaveOptions = {
  studentId: string;
  courseId: string;
  templateId: string;
  confirmed: Confirmed;
  transport: SaveTransport;
  /** 보관분에 함께 둘 과제·열 이름 */
  about?: PendingRecord["about"];
  /** 보관 행의 주인(탭마다 다르다) */
  writer?: string;
  /** 주인 잠금을 잡은 뒤 이행한다: 그 전에는 쓰지 않는다. */
  ready?: Promise<void>;
  /** 저장을 영영 멈췄다: 잠금을 놓아 다른 탭이 내 행을 이어받게 한다. */
  unlock?: () => void;
  /** 살아 있는 저장기들. 없으면 남의 행은 모두 주인이 끝난 것이다. */
  alive?: () => Promise<Set<string>>;
  /** 살아 있는 다른 탭의 글이 있을 때 다시 보는 간격. 기기 안에서만 본다. */
  recheckMs?: number;
  /** 서버의 지금 상태를 읽는다. 마감에 거부된 보관분을 다시 보기 전과, 보관 행을 이어받거나 지우기 전에 부른다. 없거나 읽지 못하면 행을 그대로 둔다. */
  checkDeadline?: () => Promise<DeadlineCheck>;
  /** 보관 저장소. 없으면(IndexedDB 불가) 보관 없이 동작한다. */
  store: PendingStore | null;
  /** 409 template_stale 뒤 템플릿을 다시 읽는다. */
  refreshTemplate?: () => Promise<void>;
  /** 셀 오류 400·403 뒤: 템플릿을 다시 읽고 대기 변경 중 맞지 않는 셀만 떼어 낸다. 읽지 못하면 null. */
  revalidate?: (changes: PendingChanges) => Promise<Revalidated | null>;
  /** 사진·문항 칸의 안내를 화면에 두는 시간 */
  droppedTtlMs?: number;
  now?: () => number;
  debounceMs?: number;
  offlineRetryMs?: number;
  maxConflicts?: number;
};

// 저장 하나는 작아 학교 와이파이가 느려도 몇 초면 끝난다. 「제출」이 저장을 기다리는 30초보다 짧아야 그 안에 결과가 난다(이슈 330).
const REQUEST_TIMEOUT_MS = 20_000;

/** run이 끝나지 않으면 끊고 late를 돌려준다. outer가 끊겨도 같다. */
async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, late: T, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
  if (outer && !outer.aborted) outer.addEventListener("abort", abort, { once: true });
  const given = new Promise<T>((resolve) => controller.signal.addEventListener("abort", () => resolve(late), { once: true }));
  try {
    return await Promise.race([run(controller.signal), given]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  }
}

const MAX_STALE_RETRIES = 2;
const isLockedStatus = (status: EntryStatus) => status === "submitted" || status === "graded";
const discardedNotice = (n: number) => (n > 0 ? `보내지 못한 변경 ${n}개를 버렸습니다. 이미 제출한 기록은 고칠 수 없습니다.` : null);

export const MESSAGES = {
  conflict: "다른 곳에서 바뀌었습니다. 내 변경은 이 기기에 보관해 두었습니다.",
  closed: "지금은 작성할 수 있는 시간이 아닙니다. 내 변경은 이 기기에 보관해 두었습니다.",
  elsewhere: "다른 탭에 아직 저장하지 않은 글이 있습니다. 그 탭을 확인하세요.",
  choiceDraft: "이 기기에 남은 글과 지금 저장된 내용이 다릅니다. 올릴지 버릴지 골라 주세요.",
  submitted: "제출한 기록은 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.",
  stale: "표가 바뀌어 저장하지 못했습니다. 새로 고친 뒤 다시 시도하세요.",
  offline: "인터넷에 연결되지 않아 이 기기에 보관해 두었습니다. 연결되면 다시 보냅니다.",
  sessionChanged: "다른 학생으로 로그인되어 있습니다. 새로 고침하세요. 내 변경은 이 기기에 보관해 두었습니다.",
  invalid: "표가 바뀌어 저장하지 못했습니다. 새로 고친 뒤 다시 시도하세요.",
  deadline: "마감이 지나 서버에 저장되지 않았습니다. 이 기기에만 남아 있습니다.",
  unchecked: "서버에 확인하지 못해 이 기기에 보관해 두었습니다. 잠시 뒤 자동으로 다시 확인합니다.",
  loggedOut: "로그인이 끝났습니다. 내용은 이 기기에 보관했습니다. 같은 반에 다시 로그인하면 다시 보냅니다. 반이 바뀌었으면 보내지 않으니 복사해 두세요.",
  loggedOutHeld: "로그인이 끝났습니다. 같은 반에 다시 로그인하면 마감을 다시 확인합니다. 쓴 내용은 이 기기에 남아 있습니다.",
  choice: "이 기기에 올리지 못한 내용이 있는데 그 뒤 서버의 내용이 달라졌습니다. 올리거나 버려 주세요.",
} as const;

type Lost = { id: string; value: DroppedValue; at: number; stored: boolean };
const NO_COLUMN = "없어진 열";
/** 같은 칸에서 a가 b를 이어 쓴 글이다(같은 글 포함) */
const covers = (a: DroppedValue, b: DroppedValue | undefined) => b !== undefined && a.rowId === b.rowId && a.key === b.key && a.text.startsWith(b.text);

export class Autosaver {
  private readonly o: Required<Pick<AutosaveOptions, "debounceMs" | "offlineRetryMs" | "maxConflicts">> & AutosaveOptions;
  private confirmed: Confirmed;
  private inflight = emptyChanges();
  private pending: PendingChanges;
  private state: SaveState = "saved";
  private baseVersion: number | null;
  private deadlineRejected: boolean;
  private choice = false;
  private written: { json: string; updatedAt: number } | null;
  private message: string | null = null;
  private conflicts = 0;
  private running: Promise<void> | null = null;
  private flushAgain = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private persistQueued = false;
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  /** 칸마다 고치기 시작할 때 서버에 있던 값 */
  private base: PendingChanges["cells"] = {};
  /** 지금 대기 글(보관 행 하나)의, 보냈지만 답을 받지 못한 값. 서버에 이 값이 있으면 남이 바꾼 것이 아니다. */
  private sent: SentValues = {};
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private discardedRows = 0;
  private signal: AbortSignal | undefined;
  /** 앞 저장이 답 없이 끊겼다: 서버의 답을 받기 전에는 다시 보내는 동안에도 보관 안내를 둔다 */
  private stalled = false;
  private notice: string | null = null;
  /** 떼어 낸 글·값: 닫을 때까지 화면과 기기에 남는다. stored가 아니면 아직 기기에 못 두었다. */
  private lost: Lost[] = [];
  private lostFailed = false;
  private writeFailed = false;
  /** 보관 행에 함께 두는 과제·열 이름 */
  private about: PendingRecord["about"];
  /** 닫은 행: 지우기 전에 읽은 것이 다시 보이지 않게 */
  private readonly closed = new Set<string>();
  /** 사진·문항 칸의 안내: 잠깐 보인다 */
  private dropped: DroppedValue[] = [];
  private droppedTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();
  private snap: SaveSnapshot;

  constructor(options: AutosaveOptions) {
    this.o = { debounceMs: 2000, offlineRetryMs: 15_000, maxConflicts: 3, ...options };
    this.confirmed = options.confirmed;
    this.about = options.about;
    this.pending = emptyChanges();
    this.baseVersion = null;
    this.deadlineRejected = false;
    this.written = null;
    this.chain = options.ready ?? Promise.resolve();
    if (isLockedStatus(this.confirmed.status)) {
      this.state = "locked";
      this.message = MESSAGES.submitted;
    }
    this.snap = this.build();
  }

  // ---- 구독(useSyncExternalStore용) ----

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): SaveSnapshot => this.snap;

  private emit(): void {
    this.snap = this.build();
    for (const listener of this.listeners) listener();
  }

  private unconfirmed(): PendingChanges {
    return mergeChanges(this.inflight, this.pending);
  }

  private build(): SaveSnapshot {
    return {
      state: this.state,
      message: this.message,
      entry: { id: this.confirmed.id, version: this.confirmed.version, status: this.confirmed.status, submittedAt: this.confirmed.submittedAt },
      rows: applyChanges(this.confirmed.rows, this.unconfirmed()),
      unsaved: !isEmptyChanges(this.unconfirmed()),
      readOnly: this.state === "locked" || this.state === "session_changed" || this.choice,
      notice: this.notice,
      dropped: [...this.lost.map((l) => l.value), ...this.dropped],
      lostUnsaved: this.lost.some((l) => !l.stored) && (this.lostFailed || !this.o.store),
      lostSince: this.lost.length > 0 ? Math.min(...this.lost.map((l) => l.at)) : undefined,
      unstored: !isEmptyChanges(this.unconfirmed()) && (this.writeFailed || !this.o.store),
      choice: this.choice,
    };
  }

  private set(state: SaveState, message: string | null = null): void {
    this.state = state;
    this.message = message;
    this.emit();
  }

  // ---- 입력 ----

  /** 변경을 더한다. 쓸 수 없는 상태면 false. 2초 뒤(마지막 변경 기준) 저장한다. */
  edit(change: (p: PendingChanges) => PendingChanges): boolean {
    if (this.state === "locked" || this.state === "session_changed" || this.choice || this.disposed) return false;
    const removed = this.pending.removeRows;
    const had = this.pending.addRows;
    this.pending = change(this.pending);
    // 보냈지만 답을 못 받은 추가 행은 서버에 있을 수 있어, 지우면 삭제도 보낸다(없는 행 삭제는 서버가 건너뛴다).
    this.pending.removeRows.push(...had.filter((id) => this.sent[id] && !this.pending.addRows.includes(id)));
    this.markBase();
    this.markRemoved(this.pending.removeRows.filter((id) => !removed.includes(id)));
    this.conflicts = 0;
    if (this.state !== "offline" && this.state !== "saving") this.state = "dirty";
    this.message = this.state === "offline" ? this.message : null;
    this.persist();
    this.emit();
    this.schedule();
    return true;
  }

  /** 셀 이탈: 바뀐 것이 있으면 기다리지 않고 저장한다. */
  blur(): void {
    if (!isEmptyChanges(this.pending)) void this.flush();
  }

  /** 지금 저장한다. 진행 중이면 그것이 끝난 뒤 한 번 더 돈다. 끝나면(성공·실패 모두) 이행한다. */
  flush(signal?: AbortSignal): Promise<void> {
    this.clearDebounce();
    this.clearRecheck();
    if (this.state === "session_changed") return this.running ?? Promise.resolve();
    if (this.running) {
      this.flushAgain = true;
      return this.running;
    }
    this.signal = signal; // 이 한 번의 저장에만 쓴다(다음 저장에 남기지 않는다)
    this.running = this.drain().finally(() => {
      this.running = null;
      this.signal = undefined;
    });
    return this.running;
  }

  /** 충돌·거부로 멈춘 뒤 다시 시도(사용자 동작·온라인 복귀). */
  retry(signal?: AbortSignal): Promise<void> {
    this.conflicts = 0;
    if (this.state === "session_changed") return Promise.resolve();
    // 탭이 멈춰 있던 사이 다른 탭이 내 행을 이어받았어도, 아직 확인받지 못한 내 글은 다시 둔다.
    if (!isEmptyChanges(this.unconfirmed())) this.persist();
    return this.flush(signal);
  }

  /** 다른 탭에서 학생이 바뀌었다(서버가 session_changed로 답했거나 화면이 알았다). 보관분은 그대로 두고 저장을 멈춘다. */
  stopForSessionChange(): void {
    this.clearDebounce();
    this.clearRetry();
    this.choice = false;
    this.persist();
    if (this.o.unlock) void this.chain.then(this.o.unlock);
    this.set("session_changed", MESSAGES.sessionChanged);
  }

  /** 화면이 없어진 칸의 글을 떼어 낸 값으로 넘긴다(긴 글 창을 연 채 열·행이 없어진 때, 이슈 207). */
  setAside(value: DroppedValue): void {
    this.showDropped([value]);
    this.persist();
  }

  /** 학생이 떼어 낸 값을 닫았다: 지금 보이는 것만 화면과 기기에서 지운다. */
  closeDropped(): void {
    const { store, studentId, templateId } = this.o;
    const closed = this.lost.map((l) => l.value);
    for (const l of this.lost) this.closed.add(l.id);
    this.lost = [];
    if (store) this.chain = this.chain.then(() => store.transact(studentId, templateId, (rows) => ({ remove: rows.filter((r) => closed.some((value) => covers(value, r.lost))).map((r) => r.key) }))).catch(() => {});
    this.emit();
  }

  /** 화면 없는 전송이 만든 저장기를 표 화면이 빌릴 때, 양식을 다시 읽는 일을 붙인다. 그 전송이 도는 중이면 끝난 뒤 한 번 더 본다. */
  attach(hooks: Pick<AutosaveOptions, "refreshTemplate" | "revalidate">): void {
    Object.assign(this.o, hooks);
    void this.running?.then(() => this.flush());
  }

  /** 마감에 거부된 글은 보내지 않아 서버의 거절을 받을 수 없다: 양식을 다시 읽어 맞지 않는 것만 떼어 낸다. 읽지 못하면 그대로 둔다. */
  private async checkHeld(): Promise<void> {
    const base = this.pending;
    const fresh = await this.o.revalidate?.(base).catch(() => null);
    if (!fresh?.dropped.length || this.disposed || this.pending !== base) return;
    this.pending = fresh.changes;
    if (isEmptyChanges(this.pending)) {
      this.choice = false;
      this.baseVersion = null;
      this.deadlineRejected = false;
      if (this.state !== "locked") {
        this.state = "saved";
        this.message = null;
      }
    }
    this.showDropped(fresh.dropped);
    this.persist();
  }

  /** 사진을 올리기 직전: 대기 중인 변경(행 추가 등)을 먼저 서버에 보내고, 서버에 있는 엔트리 id(없으면 null)를 돌려준다. */
  async entryIdAfterFlush(): Promise<string | null> {
    await this.flush();
    return this.confirmed.id;
  }

  /** 서버가 확인한 엔트리로 기준을 바꾼다(제출 응답 등). 보낼 변경은 그대로 둔다. */
  setConfirmed(entry: Confirmed, ownWrite = false): void {
    if (ownWrite && this.baseVersion === this.confirmed.version) this.baseVersion = entry.version;
    this.confirmed = entry;
    if (isLockedStatus(entry.status)) {
      this.notice = discardedNotice(countChanges(this.unconfirmed()));
      this.pending = emptyChanges();
      this.inflight = emptyChanges();
      this.sent = {};
      this.choice = false;
      this.forget();
      this.set("locked", MESSAGES.submitted);
    } else {
      this.emit();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearDebounce();
    this.clearRecheck();
    this.clearRetry();
    if (this.droppedTimer !== null) clearTimeout(this.droppedTimer);
    this.droppedTimer = null;
    this.listeners.clear();
  }

  /** 보관 쓰기까지 모두 끝난 뒤 이행한다(시험·로그아웃이 보관 결과를 읽기 전에 기다린다). */
  async settled(): Promise<void> {
    await this.running;
    await this.chain;
  }

  // ---- 타이머 ----

  private clearDebounce(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }
  private clearRecheck(): void {
    if (this.recheckTimer !== null) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
  }
  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
  private schedule(): void {
    this.clearDebounce();
    if (this.disposed) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush();
    }, this.o.debounceMs);
  }

  private showDropped(values: DroppedValue[]): void {
    for (const value of values.filter((v) => v.kind === undefined)) this.addLost(value);
    const notices = values.filter((v) => v.kind !== undefined);
    if (notices.length > 0) {
      this.dropped = notices;
      if (this.droppedTimer !== null) clearTimeout(this.droppedTimer);
      this.droppedTimer = setTimeout(() => {
        this.droppedTimer = null;
        this.dropped = [];
        this.emit();
      }, this.o.droppedTtlMs ?? 10_000);
    }
    this.emit();
  }

  /** 같은 칸을 이어 쓴 것은 긴 것 하나로 둔다. 다른 글이면 둘 다 남긴다. */
  private addLost(value: DroppedValue): void {
    // 기기에 둔 것은 그사이 다른 탭이 닫았을 수 있어, 있다고 믿지 않고 다시 둔다(남아 있으면 쓸 때 합친다).
    if (this.lost.some((l) => !l.stored && covers(l.value, value))) return;
    const older = this.lost.find((l) => covers(value, l.value) || covers(l.value, value));
    // 없어진 열은 이름을 모를 수 있다: 먼저 알던 이름을 잇는다.
    const label = older && value.label.endsWith(NO_COLUMN) ? older.value.label : value.label;
    this.lost = [...this.lost.filter((l) => l !== older), { id: `lost.${crypto.randomUUID()}`, value: { ...value, label }, at: (this.o.now ?? Date.now)(), stored: false }];
  }

  // ---- 보관 ----

  /** 서버가 아직 확인하지 않은 변경 전부(보내는 중 + 대기)를 기기에 둔다. 연달아 부르면 한 번에 쓴다. */
  private persist(): void {
    const { store } = this.o;
    // 보관소가 없어도 baseVersion은 있어야 마감 뒤 서버 내용이 그대로인지 알 수 있다.
    if (!isEmptyChanges(this.unconfirmed())) this.baseVersion ??= this.confirmed.version;
    if (!store || this.persistQueued) return;
    this.persistQueued = true;
    this.chain = this.chain
      .then(async () => {
        this.persistQueued = false;
        const { studentId, courseId, templateId, writer } = this.o;
        const all = this.unconfirmed();
        let own: Omit<PendingRecord, "key"> | null = null;
        if (isEmptyChanges(all)) {
          this.baseVersion = null;
          this.deadlineRejected = false;
          this.written = null;
          this.base = {};
          this.sent = {};
        } else {
          // 내용이 그대로면 updatedAt을 바꾸지 않는다(거부가 반복돼도 7일 정리가 걸리게).
          const json = this.fingerprint(all);
          const updatedAt = this.written?.json === json ? this.written.updatedAt : (this.o.now ?? Date.now)();
          this.written = { json, updatedAt };
          own = { studentId, courseId, templateId, writer, changes: all, about: this.about, rowNumbers: this.rowNumbers(all), base: this.base, sent: this.sent, baseVersion: this.baseVersion ?? this.confirmed.version, deadlineRejected: this.deadlineRejected, updatedAt };
        }
        const added = this.lost.filter((l) => !l.stored);
        if (added.length === 0) return own ? store.put(own) : store.remove(studentId, templateId, writer);
        // 떼어 낸 글을 두는 것과 내 행에서 빼는 것은 한 트랜잭션이다. 다른 탭이 둔 글과도 여기서 합친다.
        await store.transact(studentId, templateId, (rows) => {
          const put = own ? [own] : [];
          const remove = own ? [] : [pendingKey(studentId, templateId, writer)];
          for (const l of added) {
            const same = rows.find((r) => r.lost && covers(r.lost, l.value));
            if (same) {
              Object.assign(l, { id: same.writer, value: same.lost, at: same.updatedAt });
              this.emit();
              continue;
            }
            remove.push(...rows.filter((r) => covers(l.value, r.lost)).map((r) => r.key));
            put.push({ studentId, courseId, templateId, writer: l.id, changes: emptyChanges(), about: this.about, lost: l.value, updatedAt: l.at });
          }
          return { put, remove };
        });
        for (const l of added) l.stored = true;
      })
      .then(() => {
        if (!this.writeFailed) return;
        this.writeFailed = false;
        this.emit();
      })
      .catch(() => {
        this.persistQueued = false; // IndexedDB를 쓸 수 없어도 저장은 계속된다
        this.writeFailed = true;
        if (this.lost.some((l) => !l.stored)) this.lostFailed = true;
        this.emit();
      });
  }

  /** 고친 행의 화면 번호: 고정 행은 id의 번호, 늘리는 행은 지금 순서 */
  private rowNumbers(changes: PendingChanges): Record<string, number> {
    const order = applyChanges(this.confirmed.rows, changes).map((row) => row.id);
    return Object.fromEntries(Object.keys(changes.cells).map((id) => [id, Number(/^r(\d+)$/.exec(id)?.[1] ?? order.indexOf(id) + 1)]));
  }

  private fingerprint(changes: PendingChanges): string {
    return JSON.stringify(changes);
  }

  /** 쓸 수 없는 엔트리의 보관분은 폐기한다. */
  private forget(): void {
    this.persist();
  }

  // ---- 서버의 지금 상태 ----

  /** 서버를 읽는다. 읽지 못했거나 이미 아는 것보다 낮은 버전(늦게 온 답)이면 unreachable이다. */
  private async readServer(): Promise<DeadlineCheck> {
    const unreachable: DeadlineCheck = { kind: "unreachable" };
    const read = (await bounded(async () => this.o.checkDeadline?.(), unreachable).catch(() => unreachable)) ?? unreachable;
    return read.kind === "found" && read.entry.version < this.confirmed.version ? unreachable : read;
  }

  // ---- 전송 ----

  /** 마감에 거부된 보관분을 지금 보내도 되는가. 마감 전이고 서버 버전이 baseVersion과 같을 때만이다. */
  private async releaseHeld(): Promise<boolean> {
    const found = await this.readServer();
    if (this.disposed) return false;
    if (found.kind === "session_changed") {
      this.stopForSessionChange();
      return false;
    }
    if (found.kind !== "found") {
      if (this.choice) return false;
      if (found.kind === "unreachable") this.goOffline(MESSAGES.unchecked);
      else if (found.kind === "unauthorized") this.set("offline", MESSAGES.loggedOutHeld);
      else this.set("closed", MESSAGES.deadline);
      return false;
    }
    if (found.duePassed) {
      this.choice = false;
      this.set("closed", MESSAGES.deadline);
      return false;
    }
    this.confirmed = found.entry;
    if (isLockedStatus(found.entry.status)) {
      this.setConfirmed(found.entry);
      return false;
    }
    if (found.entry.version !== this.baseVersion) {
      if (!changesNothing(this.confirmed.rows, this.pending)) {
        this.holdForChoice();
        return false;
      }
      this.dropPending(); // 서버에 이미 있는 내용이다. 이어서 남은 보관 행을 본다.
    }
    return true;
  }

  /** 마감에 거부됐던 글은 연결·로그인이 돌아와도 마감부터 확인하므로, 저장을 약속하는 문구를 바꾼다. */
  private offlineText(message: string): string {
    if (!this.deadlineRejected) return message;
    return message === MESSAGES.loggedOut ? MESSAGES.loggedOutHeld : MESSAGES.unchecked;
  }

  /** 보관한 채 offline으로 두고 잠시 뒤 다시 시도한다. */
  private goOffline(message: string): void {
    this.clearRetry();
    this.set("offline", this.offlineText(message));
    if (!this.disposed) this.retryTimer = setTimeout(() => void this.flush(), this.o.offlineRetryMs);
  }

  private holdForChoice(state: SaveState = "closed", message: string = MESSAGES.choice): void {
    this.choice = true;
    this.set(state, message);
  }

  /** 올리기: 지금의 서버 내용 위에 보관분을 얹어 보낸다. */
  applyMine(): Promise<void> {
    if (!this.choice) return Promise.resolve();
    this.choice = false;
    this.deadlineRejected = false;
    this.rebase(); // 지금 서버 값을 덮기로 골랐다
    this.baseVersion = this.confirmed.version;
    this.conflicts = 0;
    this.persist();
    return this.flush();
  }

  /** 버리기: 보관분을 지우고 서버 내용을 보인다. */
  async discardMine(): Promise<void> {
    if (!this.choice) return;
    this.dropPending();
    await this.flush(); // 남은 보관 행이 있으면 이어받는다
    await this.chain;
  }

  private dropPending(): void {
    this.choice = false;
    this.pending = emptyChanges();
    this.base = {};
    this.sent = {};
    this.deadlineRejected = false; // 보관소가 없으면 persist가 초기화하지 않는다
    this.baseVersion = null;
    this.persist();
    this.set("saved");
  }

  private async drain(): Promise<void> {
    for (;;) {
      this.flushAgain = false;
      if (this.deadlineRejected && !isEmptyChanges(this.pending)) await this.checkHeld();
      if (this.deadlineRejected && !isEmptyChanges(this.pending) && !(await this.releaseHeld())) return;
      this.askIfOverwrites();
      await this.sendAll();
      await this.chain; // 보관 쓰기까지 끝난 뒤에 마무리한다(그 사이 들어온 flush 요청을 놓치지 않는다)
      if (this.flushAgain && !isEmptyChanges(this.pending) && this.state !== "locked" && !this.deadlineRejected) continue;
      if (this.state !== "session_changed" && isEmptyChanges(this.pending)) {
        // 남은 보관 행이 없어야 「저장됨」이다. 잠긴 기록의 남은 행도 여기서 정리한다.
        const { took, busy, blocked } = await this.takeOver();
        if (took) continue;
        if (!isEmptyChanges(this.pending)) break; // 보는 동안 새로 썼다
        if (blocked || this.state === "locked" || this.choice) break;
        if (!busy) this.set("saved");
        else {
          this.set("elsewhere", MESSAGES.elsewhere);
          if (!this.disposed) this.recheckTimer = setTimeout(() => void this.flush(), this.o.recheckMs ?? 5_000);
        }
      }
      break;
    }
    // 서버를 읽는 동안 쓴 글은 아직 「저장 중」일 수 있다: 다시 예약한다.
    if (!isEmptyChanges(this.pending) && (this.state === "dirty" || this.state === "saved" || this.state === "saving")) {
      this.state = "dirty";
      this.emit();
      this.schedule();
    }
  }

  // ---- 이어받기(ADR 0022, 이슈 237) ----

  /** 이 저장기가 제출·채점 때문에 버린 보관 변경 수 */
  get discarded(): number {
    return this.discardedRows;
  }

  private serverValue(rowId: string, key: string): unknown {
    return this.confirmed.rows.find((r) => r.id === rowId)?.cells[key] ?? null;
  }

  private markBase(): void {
    for (const [rowId, cells] of Object.entries(this.pending.cells))
      for (const key of Object.keys(cells)) {
        if (this.base[rowId]?.[key] === undefined) this.base[rowId] = { ...this.base[rowId], [key]: this.serverValue(rowId, key) };
      }
  }

  private markRemoved(rowIds: string[]): void {
    for (const rowId of rowIds) this.base[rowId] = { ...this.confirmed.rows.find((r) => r.id === rowId)?.cells, ...this.base[rowId] };
  }

  /** 지금의 서버 값을 고치기 시작한 값으로 삼는다. */
  private rebase(): void {
    this.base = {};
    this.markBase();
    this.markRemoved(this.pending.removeRows);
  }

  /**
   * 내 대기 글이 없을 때, 주인이 끝난 행 하나를 내 행으로 옮겨 온다. 옮기거나 지우기 전에 서버의 지금 상태를 읽고 그것과만 비교한다.
   * busy는 지금 손대지 못한 행이 남았다는 뜻이고, blocked는 서버를 읽지 못해 그대로 두었다는 뜻이다.
   */
  private async takeOver(): Promise<{ took: boolean; busy: boolean; blocked: boolean }> {
    const found = { took: false, busy: false, blocked: false };
    const { store, studentId, templateId } = this.o;
    if (!store || this.disposed) return found;
    const me = this.o.writer ?? "";
    try {
      await this.chain;
      // 행을 먼저 읽고 누가 살아 있는지 본 뒤에 서버를 읽는다: 그때 이미 끝난 주인의 저장은 모두 서버 상태에 들어 있다.
      const all = (await store.listForStudent(studentId)).filter((r) => r.templateId === templateId);
      this.showStored(all);
      // 떼어 낸 글의 행은 보이기만 한다: 이어받지도 지우지도 않는다.
      const rows = all.filter((r) => !r.lost);
      if (rows.length === 0) return found;
      const alive = this.o.alive ? await this.o.alive().catch(() => null) : new Set<string>();
      const dead = new Map(rows.filter((r) => (r.writer ?? "") === me || (alive !== null && !alive.has(r.writer ?? ""))).map((r) => [r.key, JSON.stringify(r)]));
      if (dead.size === 0) return { ...found, busy: true };
      if (!(await this.readForTakeOver())) return { ...found, blocked: true };
      await store.transact(studentId, templateId, (current) => {
        const put: PendingRecord[] = [];
        const remove: string[] = [];
        for (const row of current.filter((r) => !r.lost).sort((a, b) => a.updatedAt - b.updatedAt)) {
          if (dead.get(row.key) !== JSON.stringify(row)) {
            found.busy = true; // 살아 있는 탭의 행이거나, 서버를 읽기 전에 본 것과 다르다
            continue;
          }
          if (this.state === "locked") {
            this.discardedRows += countChanges(row.changes);
            this.notice = discardedNotice(this.discardedRows);
            remove.push(row.key);
            continue;
          }
          if (found.took || !isEmptyChanges(this.unconfirmed())) continue;
          if (!row.deadlineRejected && changesNothing(this.confirmed.rows, row.changes)) {
            remove.push(row.key); // 서버에 이미 있는 내용이다
            continue;
          }
          if ((row.writer ?? "") !== me) remove.push(row.key);
          this.load(row);
          put.push({ ...row, writer: this.o.writer });
          found.took = true;
        }
        return { put, remove };
      });
    } catch {
      return { took: false, busy: false, blocked: false }; // 보관소를 쓸 수 없다
    }
    if (this.state === "locked") this.emit();
    return found;
  }

  /** 서버의 지금 상태를 새 기준으로 삼는다. 읽지 못하면 false(행을 그대로 두고 이유를 보인다). */
  private async readForTakeOver(): Promise<boolean> {
    const read = await this.readServer();
    if (this.disposed) return false;
    if (read.kind === "session_changed") {
      this.stopForSessionChange();
      return false;
    }
    if (!isEmptyChanges(this.unconfirmed())) return false; // 읽는 동안 새로 썼다
    if (read.kind !== "found") {
      if (this.state === "locked") return false;
      if (read.kind === "unreachable") this.goOffline(MESSAGES.unchecked);
      else if (read.kind === "unauthorized") this.set("offline", MESSAGES.loggedOut);
      else this.set("closed", MESSAGES.closed);
      return false;
    }
    this.confirmed = read.entry;
    // 잠긴 채 열려 있던 화면도 재작성이 허용됐으면 풀린다.
    if (isLockedStatus(read.entry.status)) this.set("locked", MESSAGES.submitted);
    else if (this.state === "locked") this.set("saved");
    else this.emit();
    return true;
  }

  /** 보관소에 있는 떼어 낸 글을 화면에 맞춘다. 아직 기기에 못 둔 것은 그대로 둔다. */
  private showStored(rows: PendingRecord[]): void {
    const kept = rows.flatMap((r) => (r.lost && !this.closed.has(r.writer!) ? [{ id: r.writer!, value: r.lost, at: r.updatedAt, stored: true }] : []));
    kept.sort((a, b) => a.at - b.at);
    const lost = [...kept, ...this.lost.filter((l) => !l.stored && !kept.some((k) => k.id === l.id))];
    if (lost.map((l) => l.id).join() === this.lost.map((l) => l.id).join()) return;
    this.lost = lost;
    this.emit(); // 「닫기」가 화면에 없는 글을 지우지 않게 바로 보인다
  }

  private load(row: PendingRecord): void {
    this.pending = row.changes;
    this.about ??= row.about;
    this.base = structuredClone(row.base ?? {});
    this.sent = structuredClone(row.sent ?? {});
    this.baseVersion = row.baseVersion ?? null;
    this.deadlineRejected = row.deadlineRejected ?? false;
    this.written = { json: this.fingerprint(row.changes), updatedAt: row.updatedAt };
    this.state = this.deadlineRejected ? "closed" : "dirty";
    this.message = this.deadlineRejected ? MESSAGES.deadline : null;
    this.emit(); // 바로 보인다: 화면에 없는 글 위에 새로 쓰는 일이 없게
  }

  /**
   * 서버의 지금 값이 고치기 시작할 때의 값(base), 내 값, 답을 못 받은 내 값(sent) 어느 것과도 다른 칸을 덮게 되면(지우는 행 포함) 묻는다.
   * 그 사이 다른 탭·기기가 바꾼 것이다. 이어받은 행과 내 행을 같은 규칙으로 본다.
   */
  private askIfOverwrites(): boolean {
    if (this.choice || this.deadlineRejected) return false;
    const moved = this.baseVersion !== null && this.baseVersion !== this.confirmed.version;
    const notMine = (rowId: string, key: string) => !this.sent[rowId]?.[key]?.some((v) => sameCell(v, this.serverValue(rowId, key)));
    const changed = (rowId: string, key: string) => !sameCell(this.serverValue(rowId, key), this.base[rowId]?.[key] ?? null) && notMine(rowId, key);
    const overwrites = Object.entries(this.pending.cells).some(([rowId, cells]) =>
      Object.entries(cells).some(([key, mine]) => !sameCell(this.serverValue(rowId, key), mine) && (this.base[rowId]?.[key] === undefined ? moved && notMine(rowId, key) : changed(rowId, key))),
    );
    const removes = this.pending.removeRows.some((rowId) => {
      const row = this.confirmed.rows.find((r) => r.id === rowId);
      const before = this.base[rowId];
      if (!row) return false;
      return before ? Object.keys({ ...before, ...row.cells }).some((key) => changed(rowId, key)) : moved;
    });
    if (overwrites || removes) this.holdForChoice("conflict", MESSAGES.choiceDraft);
    return overwrites || removes;
  }

  private async send(): Promise<SendResult> {
    const body = toBody(this.inflight);
    const offline = (): SendResult => ({ kind: "offline", message: MESSAGES.offline });
    const late = offline(); // 시간 초과는 이 객체 자체로 알아본다
    const { id, version } = this.confirmed;
    try {
      const result = await bounded(async (signal) => (id === null ? this.o.transport.createFirst(this.o.templateId, body, signal) : this.o.transport.patch(id, version, body, signal)), late, this.signal);
      this.stalled = result === late;
      return result;
    } catch {
      return offline();
    }
  }

  /** 대기 중인 변경을 서버가 받을 때까지(또는 멈출 이유가 생길 때까지) 보낸다. */
  private async sendAll(): Promise<void> {
    if (this.choice) return;
    this.clearRetry();
    let stale = 0;
    let revalidated = false;
    for (;;) {
      if (isEmptyChanges(this.pending)) return;
      this.inflight = this.pending;
      this.pending = emptyChanges();
      if (this.stalled) this.set("offline", this.offlineText(MESSAGES.offline));
      else this.set("saving");
      // 답을 받기 전에 닫혀도 남게, 보내기 전에 행에 적는다. 서버가 분명히 답하면(받지 않았으면) 되돌린다.
      const sentBefore = this.sent;
      this.sent = addSent(this.sent, this.inflight);
      this.persist();
      const result = await this.send();
      if (result.kind !== "offline") this.sent = sentBefore;

      if (result.kind === "ok") {
        this.confirmed = result.entry;
        this.inflight = emptyChanges();
        this.conflicts = 0;
        this.deadlineRejected = false;
        this.baseVersion = isEmptyChanges(this.pending) ? null : result.entry.version;
        this.sent = {};
        this.rebase();
        this.persist();
        if (isLockedStatus(result.entry.status)) return this.set("locked", MESSAGES.submitted);
        if (isEmptyChanges(this.pending)) return;
        this.state = "dirty";
        this.emit();
        if (!this.flushAgain) return;
        continue;
      }

      // 이 아래는 모두 서버가 변경을 받지 않았다: 보낸 것을 대기 변경과 합쳐 다시 보낼 수 있게 둔다.
      this.pending = this.unconfirmed();
      this.inflight = emptyChanges();

      if (result.kind === "conflict") {
        this.confirmed = result.current;
        this.conflicts++;
        if (isLockedStatus(result.current.status)) {
          this.notice = discardedNotice(countChanges(this.pending));
          this.pending = emptyChanges();
          this.forget();
          return this.set("locked", MESSAGES.submitted);
        }
        if (this.deadlineRejected) {
          if (changesNothing(this.confirmed.rows, this.pending)) return this.dropPending();
          this.persist(); // 마감에 거부됐던 내용은 다시 얹지 않는다
          return this.holdForChoice();
        }
        if (this.askIfOverwrites()) return this.persist();
        if (this.conflicts >= this.o.maxConflicts) {
          this.persist();
          return this.set("conflict", MESSAGES.conflict);
        }
        continue; // current 위에 자기 변경을 다시 얹어 바로 다시 보낸다
      }
      if (result.kind === "template_stale") {
        if (++stale > MAX_STALE_RETRIES || !this.o.refreshTemplate) {
          this.persist();
          return this.set("rejected", MESSAGES.stale);
        }
        try {
          await this.o.refreshTemplate();
        } catch {
          this.persist();
          return this.goOffline(MESSAGES.offline);
        }
        continue;
      }

      if (result.kind === "locked") {
        // 이미 제출·채점된 엔트리만 보관분을 버린다(사용자 결정 O).
        this.notice = discardedNotice(countChanges(this.pending));
        this.pending = emptyChanges();
        this.forget();
        return this.set("locked", result.message);
      }
      if (result.kind === "session_changed") return this.stopForSessionChange();
      if (result.kind === "deadline") {
        this.deadlineRejected = true;
        this.persist();
        return this.set("closed", result.message);
      }
      if (result.kind === "invalid_attachments") {
        // 문제 사진 id만 대기 변경에서 떼어 내고(글자 등은 그대로) 나머지를 다시 보낸다. 대기 변경에 없는 id면 멈춘다.
        const stripped = removeAttachmentIds(this.pending, result.ids);
        if (stripped.affected.length === 0) {
          this.persist();
          return this.set("rejected", result.message || MESSAGES.invalid);
        }
        this.pending = stripped.changes;
        this.showDropped(stripped.affected.map((a) => ({ rowId: a.rowId, key: a.key, label: a.key, text: `사진 ${a.count}장`, reason: `사진 ${a.count}장을 다시 올려 주세요`, kind: "photo" as const })));
        this.persist();
        continue;
      }
      if (result.kind === "invalid_problems") {
        // 거부된 문항을 고른 셀 변경만 대기 변경에서 떼어 내고(서버의 기존 값은 그대로) 나머지를 다시 보낸다. 대기 변경에 없는 id면 멈춘다.
        const stripped = removeProblemRefs(this.pending, result.ids);
        if (stripped.affected.length === 0) {
          this.persist();
          return this.set("rejected", result.message || MESSAGES.invalid);
        }
        this.pending = stripped.changes;
        this.showDropped(stripped.affected.map((a) => ({ rowId: a.rowId, key: a.key, label: a.key, text: "연습문제", reason: "비공개이거나 지워진 문항이라 고를 수 없습니다. 다시 골라 주세요", kind: "problem" as const })));
        this.persist();
        continue;
      }
      if (result.kind === "invalid_cells") {
        // 템플릿이 바뀌어 대기 변경의 일부가 맞지 않게 됐다: 다시 검사해 무효한 셀을 떼어 내고 나머지를 보낸다(사용자 결정 P). 두 번째부터는 뗄 것이 있을 때만 잇는다.
        // 다시 읽는 동안 쓴 변경이 사라지지 않게, 검사 대상은 보내는 중인 묶음(inflight)으로 두고 새 변경은 pending에 쌓는다.
        const base = this.pending;
        let fresh: Revalidated | null | undefined;
        if (this.o.revalidate) {
          this.inflight = base;
          this.pending = emptyChanges();
          fresh = await this.o.revalidate(base).catch(() => null);
          this.inflight = emptyChanges();
          this.pending = mergeChanges(fresh?.changes ?? base, this.pending);
        }
        if (fresh === undefined || (fresh !== null && countChanges(fresh.changes) === countChanges(base) && (revalidated || fresh.dropped.length === 0))) {
          this.persist();
          return this.set("rejected", result.message || MESSAGES.invalid);
        }
        if (fresh === null) {
          this.persist();
          return this.goOffline(MESSAGES.offline);
        }
        revalidated = true;
        this.showDropped(fresh.dropped);
        this.persist();
        continue;
      }
      this.persist();
      if (result.kind === "offline") {
        return this.goOffline(result.message);
      }
      return this.set(result.kind === "closed" ? "closed" : "rejected", result.message);
    }
  }
}
