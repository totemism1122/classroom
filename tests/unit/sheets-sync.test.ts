import { describe, expect, it, vi } from "vitest";
import { Autosaver, type Confirmed, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell } from "@/modules/sheets/client/changes";
import { PENDING_TTL_MS, createMemoryStore } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";
import type { MyEntry } from "@/modules/sheets/entries";

const C = "course-1";

const myEntry = (templateId: string, over: Partial<MyEntry["entry"]> = {}): MyEntry =>
  ({ template: { id: templateId }, entry: { id: `e-${templateId}`, templateId, version: 1, status: "draft", data: { rows: [] }, teacher: {}, notes: [], ...over } }) as unknown as MyEntry;

function setup(entries: MyEntry[] | null, patch?: SaveTransport["patch"]) {
  const store = createMemoryStore();
  const calls: { studentOf?: string; entryId: string; version: number; body: unknown }[] = [];
  const transport: SaveTransport = {
    createFirst: async () => ({ kind: "ok", entry: { id: "x", version: 1, status: "draft", rows: [] } }),
    patch:
      patch ??
      (async (entryId, version, body) => {
        calls.push({ entryId, version, body });
        return { kind: "ok", entry: { id: entryId, version: version + 1, status: "draft", rows: [] } } satisfies SendResult;
      }),
  };
  const fetchEntries = vi.fn(async () => entries);
  const sync = new PendingSync({ store, transportFor: () => transport, fetchEntries, now: () => 10 * PENDING_TTL_MS });
  return { store, sync, calls, fetchEntries, transport };
}

const put = (store: ReturnType<typeof createMemoryStore>, studentId: string, templateId: string, value: string, updatedAt = 10 * PENDING_TTL_MS) =>
  store.put({ studentId, courseId: C, templateId, changes: setCell(emptyChanges(), "r1", "a", value), updatedAt });

describe("보관분 전송(재방문·로그아웃)", () => {
  it("이 학생의 보관분만 서버 버전 위에 보내고, 보내면 지운다. 다른 학생의 것은 그대로다", async () => {
    const { store, sync, calls } = setup([myEntry("t1", { version: 4 })]);
    await put(store, "s1", "t1", "내 것");
    await put(store, "s2", "t1", "남의 것");
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0 });
    expect(calls).toEqual([{ entryId: "e-t1", version: 4, body: { cells: [{ rowId: "r1", key: "a", value: "내 것" }] } }]);
    expect(await store.get("s1", "t1")).toBeNull();
    expect((await store.get("s2", "t1"))!.changes.cells.r1.a).toBe("남의 것");
  });

  it("보내지 못하면 보관분을 남기고 남은 수를 돌려준다(로그아웃이 경고한다)", async () => {
    const { store, sync } = setup([myEntry("t1")], async () => ({ kind: "offline", message: "연결 없음" }));
    await put(store, "s1", "t1", "값");
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 1 });
    expect(await store.get("s1", "t1")).not.toBeNull();
  });

  it("엔트리 목록을 읽지 못하면 아무것도 지우지 않고 남은 수를 돌려준다", async () => {
    const { store, sync } = setup(null);
    await put(store, "s1", "t1", "값");
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 1 });
    expect(await store.get("s1", "t1")).not.toBeNull();
  });

  it("내려간 템플릿이나 이미 제출된 엔트리의 보관분은 더 쓸 수 없어 버린다", async () => {
    const { store, sync, calls } = setup([myEntry("t2", { status: "submitted" })]);
    await put(store, "s1", "t1", "내려간 템플릿");
    await put(store, "s1", "t2", "제출됨");
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0 });
    expect(calls).toEqual([]);
    expect(await store.listForStudent("s1")).toEqual([]);
  });

  it("보관분이 없으면 서버에 묻지 않는다", async () => {
    const { sync, fetchEntries } = setup([]);
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0 });
    expect(fetchEntries).not.toHaveBeenCalled();
  });

  it("열려 있는 그리드의 저장기는 그 저장기로 보내고 화면 없이 또 보내지 않는다", async () => {
    const { store, sync, calls, transport, fetchEntries } = setup([myEntry("t1")]);
    const confirmed: Confirmed = { id: "e-t1", version: 1, status: "draft", rows: [] };
    const saver = new Autosaver({ studentId: "s1", courseId: C, templateId: "t1", confirmed, transport, store });
    const unregister = sync.registerLive("t1", saver);
    saver.edit((p) => setCell(p, "r1", "a", "쓰는 중"));
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0 });
    expect(calls).toHaveLength(1);
    expect(fetchEntries).not.toHaveBeenCalled();
    unregister();
    saver.dispose();
  });

  it("7일이 지난 보관분을 지운다", async () => {
    const { store, sync } = setup([]);
    const now = 10 * PENDING_TTL_MS;
    await put(store, "s1", "old", "옛", now - PENDING_TTL_MS - 1);
    await put(store, "s1", "new", "새", now - 1000);
    await sync.purgeExpired();
    expect((await store.listForStudent("s1")).map((r) => r.templateId)).toEqual(["new"]);
  });

  it("보관소가 없으면(IndexedDB 불가) 남은 것이 없다", async () => {
    const sync = new PendingSync({ store: null, transportFor: () => ({ createFirst: vi.fn(), patch: vi.fn() }), fetchEntries: async () => [] });
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0 });
    await sync.purgeExpired();
  });
});
