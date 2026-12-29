// 오프라인 보관(ADR 0022 사용자 결정 J): 아직 서버가 확인하지 않은 변경을 이 기기의 IndexedDB에 학생·템플릿별로 둔다.
// - 키는 `<학생 id>/<템플릿 id>/<저장기 id>`다. 저장기(탭)마다 자기 행만 쓰고 지운다(ADR 0022, 이슈 237). 저장기 id가 없는 옛 행은 주인이 끝난 행이다.
//   개별코드·이름 같은 다른 식별 정보는 키에도 값에도 넣지 않는다. 값은 학생이 쓴 셀 변경, 양식이 바뀌어 떼어 낸 값, 과제·열 이름뿐이다.
// - 조회는 항상 학생 id로 한다: 다른 학생이 같은 기기로 로그인해도 그 학생의 것만 보인다(섞이지 않는다).
// - 마지막으로 바뀐 지 7일이 지난 보관분은 지운다.
// 저장소 계층을 인터페이스(PendingStore)로 나눠 자동 저장 시험은 메모리 구현을 쓴다. IndexedDB 구현은 fake-indexeddb로 따로 시험한다.

import type { DroppedValue } from "./autosave";
import type { PendingChanges, SentValues } from "./changes";

export type PendingRecord = {
  key: string;
  studentId: string;
  courseId: string;
  templateId: string;
  /** 이 행을 쓴 저장기(옛 행은 없다) */
  writer?: string;
  changes: PendingChanges;
  /** 과제·열 이름. 반을 옮긴 뒤에는 서버에 물을 수 없어 함께 둔다(이슈 232). */
  about?: { title: string; labels: Record<string, string> };
  /** changes에 있는 행의 화면 번호(이슈 232) */
  rowNumbers?: Record<string, number>;
  /** 양식이 바뀌어 떼어 낸 값 하나(이슈 207). 값마다 따로 한 행이고 다시 쓰지 않는다: updatedAt은 떼어 낸 때다. 서버로 보내지 않고 「닫기」와 7일 정리로만 지운다. */
  lost?: DroppedValue;
  /** 칸마다 고치기 시작할 때 서버에 있던 값(rowId → key, 없었으면 null) */
  base?: PendingChanges["cells"];
  /** 이 행의 값 중 보냈지만 답을 받지 못한 것. 행과 함께 옮겨 가고 지워진다. */
  sent?: SentValues;
  /** 이 변경이 올라타 있는 서버 버전(엔트리가 없으면 0, ADR 0027 6절). 처음 보관할 때 정하고 자기 저장이 성공했을 때만 올린다. */
  baseVersion?: number;
  /** 마감으로 거부됐다: 서버가 마감 전이라고 할 때만 다시 본다. */
  deadlineRejected?: boolean;
  /** 마지막으로 바뀐 시각(ms). 7일 정리의 기준이다. */
  updatedAt: number;
};

export type RowChanges = { put?: Omit<PendingRecord, "key">[]; remove?: string[] };

export interface PendingStore {
  get(studentId: string, templateId: string, writer?: string): Promise<PendingRecord | null>;
  put(record: Omit<PendingRecord, "key">): Promise<void>;
  remove(studentId: string, templateId: string, writer?: string): Promise<void>;
  /** 이 학생·템플릿의 행들을 읽고 바꾸는 일을 한 트랜잭션으로 한다. change는 바로 돌려줘야 한다(그 안에서 기다리지 않는다). */
  transact(studentId: string, templateId: string, change: (rows: PendingRecord[]) => RowChanges): Promise<void>;
  listForStudent(studentId: string): Promise<PendingRecord[]>;
  /** updatedAt이 cutoff보다 오래된 보관분을 모든 학생 것에서 지운다. 지운 수를 돌려준다. */
  purgeOlderThan(cutoff: number): Promise<number>;
}

export const aboutOf = (title: string, columns: { key: string; label: string }[]): NonNullable<PendingRecord["about"]> => ({ title, labels: Object.fromEntries(columns.map((c) => [c.key, c.label])) });

export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** updatedAt인 보관분은 이 시각이 지나면 정리에서 지워진다 */
export const purgeableFrom = (updatedAt: number) => updatedAt + PENDING_TTL_MS;
export const pendingKey = (studentId: string, templateId: string, writer?: string) => (writer ? `${studentId}/${templateId}/${writer}` : `${studentId}/${templateId}`);
const keyed = (r: Omit<PendingRecord, "key">): PendingRecord => ({ ...r, key: pendingKey(r.studentId, r.templateId, r.writer) });

export function createMemoryStore(): PendingStore {
  const records = new Map<string, PendingRecord>();
  const clone = (r: PendingRecord): PendingRecord => structuredClone(r);
  const put = (record: Omit<PendingRecord, "key">) => {
    const row = keyed(record);
    records.set(row.key, clone(row));
  };
  return {
    async get(studentId, templateId, writer) {
      const found = records.get(pendingKey(studentId, templateId, writer));
      return found ? clone(found) : null;
    },
    async put(record) {
      put(record);
    },
    async remove(studentId, templateId, writer) {
      records.delete(pendingKey(studentId, templateId, writer));
    },
    async transact(studentId, templateId, change) {
      const changed = change([...records.values()].filter((r) => r.studentId === studentId && r.templateId === templateId).map(clone));
      for (const key of changed.remove ?? []) records.delete(key);
      for (const record of changed.put ?? []) put(record);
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
    async get(studentId, templateId, writer) {
      const { os } = await store("readonly");
      return ((await request(os.get(pendingKey(studentId, templateId, writer)))) as PendingRecord | undefined) ?? null;
    },
    async put(record) {
      const { tx, os } = await store("readwrite");
      os.put(keyed(record));
      await done(tx);
    },
    async remove(studentId, templateId, writer) {
      const { tx, os } = await store("readwrite");
      os.delete(pendingKey(studentId, templateId, writer));
      await done(tx);
    },
    async transact(studentId, templateId, change) {
      const { tx, os } = await store("readwrite");
      const finished = done(tx);
      const read = os.index("studentId").getAll(studentId);
      let failure: unknown;
      // 읽은 바로 그 콜백에서 쓴다: 사이에 다른 탭의 쓰기가 끼지 못한다.
      read.onsuccess = () => {
        try {
          const changed = change((read.result as PendingRecord[]).filter((r) => r.templateId === templateId));
          for (const key of changed.remove ?? []) os.delete(key);
          for (const record of changed.put ?? []) os.put(keyed(record));
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      await finished.catch((error) => {
        throw failure ?? error;
      });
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

/** ms 안에 끝나지 않으면 거부한다. */
export const within = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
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

/** 저장소 호출마다 시간 제한을 건다. IndexedDB가 응답하지 않아도(사생활 보호 모드·차단된 저장소) 그리드·제출·로그아웃이 멈추지 않고, 호출은 거부되어 보관 없이 계속한다. */
export function withTimeout(inner: PendingStore, ms: number): PendingStore {
  const limit = <T>(work: Promise<T>) => within(work, ms);
  return {
    get: (studentId, templateId, writer) => limit(inner.get(studentId, templateId, writer)),
    put: (record) => limit(inner.put(record)),
    remove: (studentId, templateId, writer) => limit(inner.remove(studentId, templateId, writer)),
    transact: (studentId, templateId, change) => limit(inner.transact(studentId, templateId, change)),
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
