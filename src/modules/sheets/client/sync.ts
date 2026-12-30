// 기기에 보관된 변경을 서버로 보내는 일(ADR 0022 사용자 결정 J·O): 화면 어디에서든 재방문·온라인 복귀·로그아웃 때 부른다.
// 같은 템플릿(키)에는 저장기가 하나만 있다: 열려 있는 그리드와 화면 없는 전송이 acquire로 같은 저장기를 나눠 쓴다(중복 전송 없음).
// flushAll은 한 번에 하나만 돈다(겹쳐 부르면 진행 중인 것이 끝난 뒤 한 번 더 돈다).
// 조회는 항상 학생 id로 한다(다른 학생의 보관분은 보이지 않는다). 7일 지난 보관분은 지운다.

import type { MyEntry } from "../entries";
import { Autosaver, type AutosaveOptions, type SaveTransport } from "./autosave";
import { confirmedOf, toDeadlineCheck, type MyEntriesResult } from "./http";
import { aboutOf, PENDING_TTL_MS, pendingKey, type PendingRecord, type PendingStore } from "./offline-store";
import type { WriterLocks } from "./writer-locks";

export type SyncDeps = {
  store: PendingStore | null;
  transportFor(courseId: string, studentId: string): SaveTransport;
  /** 내 강좌의 템플릿별 엔트리 */
  fetchEntries(courseId: string, studentId: string, signal?: AbortSignal): Promise<MyEntriesResult>;
  now?: () => number;
  /** 저장기가 살아 있음을 알리는 잠금. 없으면(Web Locks 없음) 남의 행은 모두 끝난 것으로 본다. */
  locks?: WriterLocks | null;
};

/** 저장기마다의 보관 행 주인 설정 */
export type Owner = Pick<AutosaveOptions, "writer" | "ready" | "alive" | "unlock">;

export type FlushOutcome = {
  /** 보내지 못해 기기에 남은 보관분 수(알 수 없으면 0이고 unknown이 true) */
  remaining: number;
  /** 양식이 바뀌어 떼어 낸 글 중 이 기기에만 남은 수 */
  lost: number;
  /** 떼어 낸 글 중 이 기기에도 두지 못한 것이 있다 */
  lostUnsaved: boolean;
  /** 보내지 못한 글 가운데 이 기기에 두었다고 확인하지 못한 것이 있다(보관소 없음·쓰기 실패) */
  unstored: boolean;
  /** 보관소를 읽지 못해 남은 것을 확인하지 못했다 */
  unknown: boolean;
  /** 이미 제출·채점된 엔트리라 버린 변경 수(사용자 결정 O) */
  discarded: number;
  /** 다른 탭에서 학생이 바뀌었다(M1) */
  sessionChanged: boolean;
};

type Entry = { saver: Autosaver; refs: number; studentId: string; unlock: () => void };

export class PendingSync {
  private readonly savers = new Map<string, Entry>();
  private inflight: Promise<FlushOutcome> | null = null;
  private next: Promise<FlushOutcome> | null = null;

  constructor(private readonly deps: SyncDeps) {}

  /** 열린 저장기에 지금 기기에 두지 못한 미전송 글이 있는가. 전송이 끝나기를 기다릴 수 없을 때 본다. */
  hasUnstored(studentId: string): boolean {
    return [...this.savers.values()].some((e) => e.studentId === studentId && e.saver.getSnapshot().unstored);
  }

  /** 이 학생·템플릿의 저장기를 빌린다(키는 학생 id를 포함한다: 같은 탭에서 학생이 바뀌어도 남의 저장기를 받지 않는다). 이미 있으면 그것을, 없으면 create로 만든다. release로 돌려주면 빌린 곳이 없을 때 정리한다. */
  acquire(studentId: string, templateId: string, create: (owner: Owner) => Autosaver): { saver: Autosaver; release: () => void } {
    const key = pendingKey(studentId, templateId);
    let entry = this.savers.get(key);
    if (!entry) {
      const writer = crypto.randomUUID();
      const lock = this.deps.locks?.hold(writer);
      const saver = create({ writer, ready: lock?.held, alive: this.deps.locks?.alive, unlock: lock?.release });
      entry = { saver, refs: 0, studentId, unlock: lock?.release ?? (() => {}) };
      this.savers.set(key, entry);
    }
    entry.refs++;
    const held = entry;
    let released = false;
    return {
      saver: held.saver,
      release: () => {
        if (released) return;
        released = true;
        if (--held.refs > 0) return;
        void held.saver.flush().finally(() => {
          if (held.refs === 0 && this.savers.get(key) === held) {
            this.savers.delete(key);
            held.saver.dispose();
            void held.saver.settled().finally(held.unlock); // 마지막 쓰기가 끝난 뒤에 놓는다
          }
        });
      },
    };
  }

  /** 7일이 지난 보관분을 지운다. 보관소를 쓸 수 없으면 건너뛴다. */
  async purgeExpired(): Promise<void> {
    try {
      await this.deps.store?.purgeOlderThan((this.deps.now ?? Date.now)() - PENDING_TTL_MS);
    } catch {
      /* 보관소를 쓸 수 없다 */
    }
  }

  /** 이 학생이 다른 강좌(옮기기 전 반)에 남긴 보관분. 보내지 않고 화면에서 보여 주기만 한다(이슈 232). */
  async elsewhere(studentId: string, courseId: string): Promise<PendingRecord[]> {
    try {
      return (await this.deps.store?.listForStudent(studentId))?.filter((r) => r.courseId !== courseId) ?? [];
    } catch {
      return []; // 보관소를 쓸 수 없다
    }
  }

  /** 학생이 닫은 보관분을 지운다. 보여 준 뒤에 바뀐 행은 남긴다. */
  async discard(studentId: string, shown: PendingRecord[]): Promise<void> {
    const seen = new Set(shown.map((record) => JSON.stringify(record)));
    try {
      for (const templateId of new Set(shown.map((record) => record.templateId)))
        await this.deps.store?.transact(studentId, templateId, (rows) => ({ remove: rows.filter((row) => seen.has(JSON.stringify(row))).map((row) => row.key) }));
    } catch {
      /* 보관소를 쓸 수 없다 */
    }
  }

  /** 이 학생의 보관분을 모두 보낸다. 한 번에 하나만 돈다. */
  flushAll(studentId: string, courseId: string, signal?: AbortSignal): Promise<FlushOutcome> {
    if (!this.inflight) {
      this.inflight = this.run(studentId, courseId, signal).finally(() => {
        this.inflight = null;
      });
      return this.inflight;
    }
    this.next ??= this.inflight
      .catch(() => undefined)
      .then(() => {
        this.next = null;
        return this.flushAll(studentId, courseId, signal);
      });
    return this.next;
  }

  private async run(studentId: string, courseId: string, signal?: AbortSignal): Promise<FlushOutcome> {
    const { store } = this.deps;
    const out: FlushOutcome = { remaining: 0, lost: 0, lostUnsaved: false, unstored: false, unknown: false, discarded: 0, sessionChanged: false };
    const held = [...this.savers].filter(([, e]) => e.studentId === studentId);
    const live = held.map(([, e]) => e.saver);
    await Promise.all(
      live.map(async (saver) => {
        await saver.retry(signal);
        await saver.settled();
      }),
    );
    if (live.some((saver) => saver.getSnapshot().state === "session_changed")) out.sessionChanged = true;
    out.lostUnsaved = live.some((saver) => saver.getSnapshot().lostUnsaved);
    out.unstored = live.some((saver) => saver.getSnapshot().unstored);
    // 저장기에만 있는 글도 남은 것으로 센다(기기에 못 쓰면 보관 행이 없다).
    const unsent = held.filter(([, e]) => e.saver.getSnapshot().unsaved).map(([key]) => key.split("/")[1]);
    if (!store) return { ...out, remaining: unsent.length };

    try {
      const rows = async () => (await store.listForStudent(studentId)).filter((r) => r.courseId === courseId);
      const mine = async () => [...new Set((await rows()).filter((r) => !r.lost).map((r) => r.templateId))];
      const templates = (await mine()).filter((templateId) => !this.savers.has(pendingKey(studentId, templateId)));
      if (templates.length > 0 && !out.sessionChanged) {
        const fetched = await this.deps.fetchEntries(courseId, studentId, signal);
        if (fetched.kind === "session_changed") out.sessionChanged = true;
        const entries = fetched.kind === "ok" ? fetched.entries : null;
        for (const templateId of entries ? templates : []) {
          const found: MyEntry | undefined = entries?.find((e) => e.template.id === templateId);
          // 템플릿이 내려갔으면(게시 취소·보관) 보관을 유지하고 다시 열리기를 기다린다(사용자 결정 O). 이미 제출·채점된 기록이면 저장기가 버린다.
          if (!found) continue;
          const temp = this.acquire(
            studentId,
            templateId,
            (owner) =>
              new Autosaver({
                ...owner,
                studentId,
                courseId,
                templateId,
                confirmed: confirmedOf(found.entry),
                checkDeadline: async () => toDeadlineCheck(await this.deps.fetchEntries(courseId, studentId, signal), templateId),
                transport: this.deps.transportFor(courseId, studentId),
                store,
                about: aboutOf(found.template.title, found.template.columns),
                now: this.deps.now,
              }),
          );
          await temp.saver.retry(signal);
          await temp.saver.settled();
          out.discarded += temp.saver.discarded;
          out.lostUnsaved ||= temp.saver.getSnapshot().lostUnsaved;
          out.unstored ||= temp.saver.getSnapshot().unstored;
          if (temp.saver.getSnapshot().state === "session_changed") out.sessionChanged = true;
          temp.release();
        }
      }
      return { ...out, remaining: new Set([...(await mine()), ...unsent]).size, lost: (await rows()).filter((r) => r.lost).length };
    } catch {
      return { ...out, unknown: true }; // 보관소를 읽지 못하면 남은 것을 알 수 없다
    }
  }
}
