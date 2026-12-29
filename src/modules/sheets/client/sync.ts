// 기기에 보관된 변경을 서버로 보내는 일(ADR 0022 사용자 결정 J·O): 화면 어디에서든 재방문·온라인 복귀·로그아웃 때 부른다.
// 같은 템플릿(키)에는 저장기가 하나만 있다: 열려 있는 그리드와 화면 없는 전송이 acquire로 같은 저장기를 나눠 쓴다(중복 전송 없음).
// flushAll은 한 번에 하나만 돈다(겹쳐 부르면 진행 중인 것이 끝난 뒤 한 번 더 돈다).
// 조회는 항상 학생 id로 한다(다른 학생의 보관분은 보이지 않는다). 7일 지난 보관분은 지운다.

import type { MyEntry } from "../entries";
import { Autosaver, type SaveTransport } from "./autosave";
import { countChanges, emptyChanges, isEmptyChanges } from "./changes";
import { confirmedOf, toDeadlineCheck, type MyEntriesResult } from "./http";
import { PENDING_TTL_MS, pendingKey, type PendingRecord, type PendingStore } from "./offline-store";

export type SyncDeps = {
  store: PendingStore | null;
  transportFor(courseId: string, studentId: string): SaveTransport;
  /** 내 강좌의 템플릿별 엔트리 */
  fetchEntries(courseId: string, studentId: string, signal?: AbortSignal): Promise<MyEntriesResult>;
  now?: () => number;
};

export type FlushOutcome = {
  /** 보내지 못해 기기에 남은 보관분 수(알 수 없으면 0이고 unknown이 true) */
  remaining: number;
  /** 보관소를 읽지 못해 남은 것을 확인하지 못했다 */
  unknown: boolean;
  /** 이미 제출·채점된 엔트리라 버린 변경 수(사용자 결정 O) */
  discarded: number;
  /** 다른 탭에서 학생이 바뀌었다(M1) */
  sessionChanged: boolean;
};

type Entry = { saver: Autosaver; refs: number; studentId: string };

/** 서버에 보낼 것이 있는 보관분. 떼어 낸 값만 남은 것(이슈 207)은 보내지 않고 못 보낸 것으로 세지 않는다. */
const unsent = (record: PendingRecord) => !isEmptyChanges(record.changes);

export class PendingSync {
  private readonly savers = new Map<string, Entry>();
  private inflight: Promise<FlushOutcome> | null = null;
  private next: Promise<FlushOutcome> | null = null;

  constructor(private readonly deps: SyncDeps) {}

  /** 이 학생·템플릿의 저장기를 빌린다(키는 학생 id를 포함한다: 같은 탭에서 학생이 바뀌어도 남의 저장기를 받지 않는다). 이미 있으면 그것을, 없으면 create로 만든다. release로 돌려주면 빌린 곳이 없을 때 정리한다. */
  acquire(studentId: string, templateId: string, create: () => Autosaver): { saver: Autosaver; release: () => void } {
    const key = pendingKey(studentId, templateId);
    let entry = this.savers.get(key);
    if (!entry) {
      entry = { saver: create(), refs: 0, studentId };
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

  /** 학생이 닫은 보관분을 지운다. */
  async discard(studentId: string, templateIds: string[]): Promise<void> {
    try {
      for (const templateId of templateIds) await this.deps.store?.remove(studentId, templateId);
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
    const out: FlushOutcome = { remaining: 0, unknown: false, discarded: 0, sessionChanged: false };
    const live = [...this.savers.values()].filter((e) => e.studentId === studentId).map((e) => e.saver);
    await Promise.all(
      live.map(async (saver) => {
        await saver.retry(signal);
        await saver.settled();
      }),
    );
    if (live.some((saver) => saver.getSnapshot().state === "session_changed")) out.sessionChanged = true;
    const liveUnsaved = live.filter((saver) => saver.getSnapshot().unsaved).length;
    if (!store) return { ...out, remaining: liveUnsaved };

    try {
      const records = (await store.listForStudent(studentId)).filter((r) => r.courseId === courseId && unsent(r) && !this.savers.has(pendingKey(studentId, r.templateId)));
      if (records.length > 0 && !out.sessionChanged) {
        const fetched = await this.deps.fetchEntries(courseId, studentId, signal);
        if (fetched.kind === "session_changed") out.sessionChanged = true;
        const entries = fetched.kind === "ok" ? fetched.entries : null;
        for (const record of entries ? records : []) {
          const found: MyEntry | undefined = entries?.find((e) => e.template.id === record.templateId);
          // 템플릿이 내려갔으면(게시 취소·보관) 보관을 유지하고 다시 열리기를 기다린다(사용자 결정 O). 이미 제출·채점된 엔트리만 버린다.
          if (!found) continue;
          if (found.entry.status === "submitted" || found.entry.status === "graded") {
            out.discarded += countChanges(record.changes);
            if (record.dropped) await store.put({ ...record, changes: emptyChanges(), baseVersion: undefined, deadlineRejected: false });
            else await store.remove(studentId, record.templateId);
            continue;
          }
          const held = this.acquire(
            studentId,
            record.templateId,
            () =>
              new Autosaver({
                studentId,
                courseId,
                templateId: record.templateId,
                confirmed: confirmedOf(found.entry),
                pending: record.changes,
                stored: record,
                checkDeadline: async () => toDeadlineCheck(await this.deps.fetchEntries(courseId, studentId, signal), record.templateId),
                transport: this.deps.transportFor(courseId, studentId),
                store,
                now: this.deps.now,
              }),
          );
          await held.saver.retry(signal);
          await held.saver.settled();
          if (held.saver.getSnapshot().state === "session_changed") out.sessionChanged = true;
          held.release();
        }
      }
      return { ...out, remaining: (await store.listForStudent(studentId)).filter((r) => r.courseId === courseId && unsent(r)).length };
    } catch {
      return { ...out, unknown: true }; // 보관소를 읽지 못하면 남은 것을 알 수 없다
    }
  }
}
