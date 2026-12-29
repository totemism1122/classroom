// 오프라인 보관(ADR 0022 사용자 결정 J): 아직 서버가 확인하지 않은 변경을 이 기기의 IndexedDB에 학생·템플릿별로 둔다.
// - 키는 `<학생 id>/<템플릿 id>`다(둘 다 uuid). 개별코드·이름 같은 다른 식별 정보는 키에도 값에도 넣지 않는다. 값은 학생이 쓴 셀 변경, 양식이 바뀌어 떼어 낸 값, 과제·열 이름뿐이다.
// - 조회는 항상 학생 id로 한다: 다른 학생이 같은 기기로 로그인해도 그 학생의 것만 보인다(섞이지 않는다).
// - 마지막으로 바뀐 지 7일이 지난 보관분은 지운다.
// 저장소 계층을 인터페이스(PendingStore)로 나눠 자동 저장 시험은 메모리 구현을 쓴다. IndexedDB 구현은 fake-indexeddb로 따로 시험한다.

import type { DroppedValue } from "./autosave";
import type { PendingChanges } from "./changes";

export type PendingRecord = {
  key: string;
  studentId: string;
  courseId: string;
  templateId: string;
  changes: PendingChanges;
  /** 과제·열 이름. 반을 옮긴 뒤에는 서버에 물을 수 없어 함께 둔다(이슈 232). */
  about?: { title: string; labels: Record<string, string> };
  /** 양식이 바뀌어 떼어 낸 값(이슈 207). 학생이 닫을 때까지 두고 서버로는 보내지 않는다. */
  dropped?: DroppedValue[];
  /** 이 변경이 올라타 있는 서버 버전(엔트리가 없으면 0, ADR 0027 6절). 처음 보관할 때 정하고 자기 저장이 성공했을 때만 올린다. */
  baseVersion?: number;
  /** 마감으로 거부됐다: 서버가 마감 전이라고 할 때만 다시 본다. */
  deadlineRejected?: boolean;
  /** 마지막으로 바뀐 시각(ms). 7일 정리의 기준이다. */
  updatedAt: number;
};

export interface PendingStore {
  get(studentId: string, templateId: string): Promise<PendingRecord | null>;
  put(record: Omit<PendingRecord, "key">): Promise<void>;
  remove(studentId: string, templateId: string): Promise<void>;
  listForStudent(studentId: string): Promise<PendingRecord[]>;
  /** updatedAt이 cutoff보다 오래된 보관분을 모든 학생 것에서 지운다. 지운 수를 돌려준다. */
  purgeOlderThan(cutoff: number): Promise<number>;
}

export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const pendingKey = (studentId: string, templateId: string) => `${studentId}/${templateId}`;

export function createMemoryStore(): PendingStore {
  const records = new Map<string, PendingRecord>();
  const clone = (r: PendingRecord): PendingRecord => structuredClone(r);
  return {
    async get(studentId, templateId) {
      const found = records.get(pendingKey(studentId, templateId));
      return found ? clone(found) : null;
    },
    async put(record) {
      const key = pendingKey(record.studentId, record.templateId);
      records.set(key, clone({ ...record, key }));
    },
    async remove(studentId, templateId) {
      records.delete(pendingKey(studentId, templateId));
    },
    async listForStudent(studentId) {
      return [...records.values()].filter((r) => r.studentId === studentId).map(clone);
    },
    async purgeOlderThan(cutoff) {
      let n = 0;
      for (const [key, r] of records) {
        if (r.updatedAt < cutoff) {
          records.delete(key);
          n++;
        }
      }
      return n;
    },
  };
}

const DB_NAME = "classroom-sheets";
const STORE = "pending";

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

/** IndexedDB 구현. 처음 쓸 때 연다(열리지 않으면 호출이 거부되고, 호출자가 보관 없이 계속한다). */
export function createIndexedDbStore(factory: IDBFactory): PendingStore {
  let opened: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: "key" });
        store.createIndex("studentId", "studentId");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("blocked"));
    }).catch((error) => {
      opened = null;
      throw error;
    });
    return opened;
  };
  const store = async (mode: IDBTransactionMode) => {
    const tx = (await open()).transaction(STORE, mode);
    return { tx, os: tx.objectStore(STORE) };
  };

  return {
    async get(studentId, templateId) {
      const { os } = await store("readonly");
      return ((await request(os.get(pendingKey(studentId, templateId)))) as PendingRecord | undefined) ?? null;
    },
    async put(record) {
      const { tx, os } = await store("readwrite");
      os.put({ ...record, key: pendingKey(record.studentId, record.templateId) });
      await done(tx);
    },
    async remove(studentId, templateId) {
      const { tx, os } = await store("readwrite");
      os.delete(pendingKey(studentId, templateId));
      await done(tx);
    },
    async listForStudent(studentId) {
      const { os } = await store("readonly");
      return (await request(os.index("studentId").getAll(studentId))) as PendingRecord[];
    },
    async purgeOlderThan(cutoff) {
      const { tx, os } = await store("readwrite");
      let n = 0;
      const cursorRequest = os.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        if ((cursor.value as PendingRecord).updatedAt < cutoff) {
          cursor.delete();
          n++;
        }
        cursor.continue();
      };
      await done(tx);
      return n;
    },
  };
}

/** 저장소 호출마다 시간 제한을 건다. IndexedDB가 응답하지 않아도(사생활 보호 모드·차단된 저장소) 그리드·제출·로그아웃이 멈추지 않고, 호출은 거부되어 보관 없이 계속한다. */
export function withTimeout(inner: PendingStore, ms: number): PendingStore {
  const limit = <T>(work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pending store timeout")), ms);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  return {
    get: (studentId, templateId) => limit(inner.get(studentId, templateId)),
    put: (record) => limit(inner.put(record)),
    remove: (studentId, templateId) => limit(inner.remove(studentId, templateId)),
    listForStudent: (studentId) => limit(inner.listForStudent(studentId)),
    purgeOlderThan: (cutoff) => limit(inner.purgeOlderThan(cutoff)),
  };
}

export const STORE_TIMEOUT_MS = 2000;

let shared: PendingStore | null = null;
/** 브라우저의 공용 저장소. IndexedDB가 없으면 null(보관 없이 동작한다). */
export function browserPendingStore(): PendingStore | null {
  if (typeof indexedDB === "undefined") return null;
  shared ??= withTimeout(createIndexedDbStore(indexedDB), STORE_TIMEOUT_MS);
  return shared;
}
