// 기기에 보관된 변경을 서버로 보내는 일(ADR 0022 사용자 결정 J): 화면 어디에서든 재방문·온라인 복귀·로그아웃 때 부른다.
// 지금 열려 있는 그리드(live)의 저장기는 그대로 flush하고, 그 밖의 보관분은 화면 없이 같은 저장기(Autosaver)로 보낸다(409 병합도 같다).
// 조회는 항상 학생 id로 한다(다른 학생의 보관분은 보이지 않는다). 7일 지난 보관분은 지운다.

import { Autosaver, type SaveTransport } from "./autosave";
import type { MyEntry } from "../entries";
import { confirmedOf } from "./http";
import { PENDING_TTL_MS, type PendingStore } from "./offline-store";

export type SyncDeps = {
  store: PendingStore | null;
  transportFor(courseId: string): SaveTransport;
  /** 내 강좌의 템플릿별 엔트리. 읽지 못하면 null. */
  fetchEntries(courseId: string): Promise<MyEntry[] | null>;
  now?: () => number;
};

export class PendingSync {
  private readonly live = new Map<string, Autosaver>();

  constructor(private readonly deps: SyncDeps) {}

  /** 열려 있는 그리드의 저장기를 등록한다(같은 템플릿을 화면 없이 또 보내지 않게). 해제 함수를 돌려준다. */
  registerLive(templateId: string, saver: Autosaver): () => void {
    this.live.set(templateId, saver);
    return () => {
      if (this.live.get(templateId) === saver) this.live.delete(templateId);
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

  /** 이 학생의 보관분을 모두 보낸다. 보내지 못해 기기에 남은 보관분의 수를 돌려준다(로그아웃이 경고에 쓴다). */
  async flushAll(studentId: string, courseId: string): Promise<{ remaining: number }> {
    const { store } = this.deps;
    await Promise.all([...this.live.values()].map(async (saver) => {
      await saver.retry();
      await saver.settled();
    }));
    if (!store) return { remaining: 0 };

    try {
      const records = (await store.listForStudent(studentId)).filter((r) => r.courseId === courseId && !this.live.has(r.templateId));
      if (records.length > 0) {
        const entries = await this.deps.fetchEntries(courseId);
        for (const record of entries ? records : []) {
          const found = entries?.find((e) => e.template.id === record.templateId);
          // 템플릿이 내려갔거나(게시 취소·보관) 이미 제출된 엔트리는 더 쓸 수 없다: 보관분을 버린다.
          if (!found || found.entry.status === "submitted" || found.entry.status === "graded") {
            await store.remove(studentId, record.templateId);
            continue;
          }
          const saver = new Autosaver({
            studentId,
            courseId,
            templateId: record.templateId,
            confirmed: confirmedOf(found.entry),
            pending: record.changes,
            transport: this.deps.transportFor(courseId),
            store,
            now: this.deps.now,
          });
          await saver.flush();
          await saver.settled();
          saver.dispose();
        }
      }
      return { remaining: (await store.listForStudent(studentId)).length };
    } catch {
      return { remaining: 0 }; // 보관소를 읽지 못하면 남은 것을 알 수 없다
    }
  }
}
