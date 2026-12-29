import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { setCell, emptyChanges } from "@/modules/sheets/client/changes";
import { PENDING_TTL_MS, createIndexedDbStore, createMemoryStore, pendingKey, withTimeout, type PendingStore } from "@/modules/sheets/client/offline-store";

const changes = (value: string) => setCell(emptyChanges(), "r1", "a", value);
const record = (studentId: string, templateId: string, value: string, updatedAt = 1000) => ({ studentId, courseId: "c1", templateId, changes: changes(value), updatedAt });

// 같은 시험을 메모리 구현과 IndexedDB 구현에 모두 돌린다.
describe.each([
  ["메모리", () => createMemoryStore()],
  ["IndexedDB(fake)", () => createIndexedDbStore(new IDBFactory())],
] as [string, () => PendingStore][])("오프라인 보관소: %s", (_name, create) => {
  it("학생·템플릿별 키로 따로 보관하고 읽는다", async () => {
    const store = create();
    await store.put(record("s1", "t1", "학생1-표1"));
    await store.put(record("s1", "t2", "학생1-표2"));
    await store.put(record("s2", "t1", "학생2-표1"));
    expect((await store.get("s1", "t1"))!.changes.cells.r1.a).toBe("학생1-표1");
    expect((await store.get("s2", "t1"))!.changes.cells.r1.a).toBe("학생2-표1");
    expect(await store.get("s2", "t2")).toBeNull();
  });

  it("학생 id로만 목록을 준다(다른 학생의 것은 섞이지 않는다)", async () => {
    const store = create();
    await store.put(record("s1", "t1", "a"));
    await store.put(record("s1", "t2", "b"));
    await store.put(record("s2", "t1", "c"));
    expect((await store.listForStudent("s1")).map((r) => r.templateId).sort()).toEqual(["t1", "t2"]);
    expect((await store.listForStudent("s2")).map((r) => r.changes.cells.r1.a)).toEqual(["c"]);
    expect(await store.listForStudent("s3")).toEqual([]);
  });

  it("같은 키에 다시 쓰면 덮어쓰고, remove는 그 키만 지운다", async () => {
    const store = create();
    await store.put(record("s1", "t1", "처음"));
    await store.put(record("s1", "t1", "나중", 2000));
    await store.put(record("s2", "t1", "남"));
    expect(await store.listForStudent("s1")).toHaveLength(1);
    expect((await store.get("s1", "t1"))).toMatchObject({ key: pendingKey("s1", "t1"), updatedAt: 2000 });
    await store.remove("s1", "t1");
    expect(await store.get("s1", "t1")).toBeNull();
    expect(await store.get("s2", "t1")).not.toBeNull();
  });

  it("7일이 지난 보관분만 지운다(모든 학생 것)", async () => {
    const store = create();
    const now = 100 * PENDING_TTL_MS;
    await store.put(record("s1", "old", "옛", now - PENDING_TTL_MS - 1));
    await store.put(record("s2", "old", "옛", now - 8 * 24 * 3600 * 1000));
    await store.put(record("s1", "edge", "경계", now - PENDING_TTL_MS));
    await store.put(record("s1", "new", "새", now - 1000));
    expect(await store.purgeOlderThan(now - PENDING_TTL_MS)).toBe(2);
    expect((await store.listForStudent("s1")).map((r) => r.templateId).sort()).toEqual(["edge", "new"]);
    expect(await store.listForStudent("s2")).toEqual([]);
  });

  it("보관 내용에 학생 id·템플릿 id·강좌 id와 변경 외의 정보가 없다", async () => {
    const store = create();
    await store.put(record("s1", "t1", "값"));
    expect(Object.keys((await store.get("s1", "t1"))!).sort()).toEqual(["changes", "courseId", "key", "studentId", "templateId", "updatedAt"]);
  });

  it("저장한 값은 꺼낸 쪽이 바꿔도 보관소에 영향이 없다", async () => {
    const store = create();
    await store.put(record("s1", "t1", "값"));
    const got = (await store.get("s1", "t1"))!;
    got.changes.cells.r1.a = "바뀜";
    expect((await store.get("s1", "t1"))!.changes.cells.r1.a).toBe("값");
  });
});

describe("IndexedDB 보관소", () => {
  it("열 수 없으면 호출이 거부되고 다시 열기를 시도한다", async () => {
    const factory = new IDBFactory();
    let fail = true;
    const flaky = { open: (...args: Parameters<IDBFactory["open"]>) => (fail ? (() => { throw new Error("blocked"); })() : factory.open(...args)) } as unknown as IDBFactory;
    const store = createIndexedDbStore(flaky);
    await expect(store.get("s1", "t1")).rejects.toThrow();
    fail = false;
    expect(await store.get("s1", "t1")).toBeNull();
  });
});

describe("시간 제한(withTimeout)", () => {
  it("응답하지 않는 저장소는 제한 시간 뒤 거부되어 호출자가 멈추지 않는다", async () => {
    const hung: PendingStore = { transact: () => new Promise(() => {}), get: () => new Promise(() => {}), put: () => new Promise(() => {}), remove: () => new Promise(() => {}), listForStudent: () => new Promise(() => {}), purgeOlderThan: () => new Promise(() => {}) };
    const store = withTimeout(hung, 20);
    await expect(store.get("s", "t")).rejects.toThrow("timeout");
    await expect(store.put({ studentId: "s", courseId: "c", templateId: "t", changes: emptyChanges(), updatedAt: 1 })).rejects.toThrow("timeout");
    await expect(store.listForStudent("s")).rejects.toThrow("timeout");
  });

  it("제때 응답하면 그대로 전달한다(오류도)", async () => {
    const inner = createMemoryStore();
    const store = withTimeout(inner, 1000);
    await store.put({ studentId: "s", courseId: "c", templateId: "t", changes: changes("값"), updatedAt: 1 });
    expect((await store.get("s", "t"))!.changes.cells.r1.a).toBe("값");
    inner.remove = async () => Promise.reject(new Error("원래 오류"));
    await expect(store.remove("s", "t")).rejects.toThrow("원래 오류");
  });
});
