import { describe, expect, it, vi } from "vitest";
import { Autosaver, type Confirmed, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell } from "@/modules/sheets/client/changes";
import type { MyEntriesResult } from "@/modules/sheets/client/http";
import { PENDING_TTL_MS, createMemoryStore, type PendingStore } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";
import { switchWarningFor, warningFor } from "@/components/sheets/sync-runner";
import type { MyEntry } from "@/modules/sheets/entries";

const C = "course-1";

const myEntry = (templateId: string, over: Partial<MyEntry["entry"]> = {}): MyEntry =>
  ({ template: { id: templateId, title: "과제", columns: [] }, entry: { id: `e-${templateId}`, templateId, version: 1, status: "draft", data: { rows: [] }, teacher: {}, notes: [], ...over } }) as unknown as MyEntry;

function setup(entries: MyEntriesResult | MyEntry[], patch?: SaveTransport["patch"], store: PendingStore | null = createMemoryStore()) {
  const calls: { entryId: string; version: number; body: unknown }[] = [];
  const transport: SaveTransport = {
    createFirst: async () => ({ kind: "ok", entry: { id: "x", version: 1, status: "draft", rows: [] } }),
    patch:
      patch ??
      (async (entryId, version, body) => {
        calls.push({ entryId, version, body });
        return { kind: "ok", entry: { id: entryId, version: version + 1, status: "draft", rows: [] } } satisfies SendResult;
      }),
  };
  const result: MyEntriesResult = Array.isArray(entries) ? { kind: "ok", entries } : entries;
  const fetchEntries = vi.fn(async () => result);
  const sync = new PendingSync({ store, transportFor: () => transport, fetchEntries, now: () => 10 * PENDING_TTL_MS });
  return { store: store as ReturnType<typeof createMemoryStore>, sync, calls, fetchEntries, transport };
}

const put = (store: PendingStore, studentId: string, templateId: string, value: string, updatedAt = 10 * PENDING_TTL_MS) =>
  store.put({ studentId, courseId: C, templateId, changes: setCell(emptyChanges(), "r1", "a", value), updatedAt });

describe("보관분 전송(재방문·로그아웃)", () => {
  it("이 학생의 보관분만 서버 버전 위에 보내고, 보내면 지운다. 다른 학생의 것은 그대로다", async () => {
    const { store, sync, calls } = setup([myEntry("t1", { version: 4 })]);
    await put(store, "s1", "t1", "내 것");
    await put(store, "s2", "t1", "남의 것");
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0, lost: 0, lostUnsaved: false, unknown: false, unstored: false, discarded: 0, sessionChanged: false });
    expect(calls).toEqual([{ entryId: "e-t1", version: 4, body: { cells: [{ rowId: "r1", key: "a", value: "내 것" }] } }]);
    expect(await store.get("s1", "t1")).toBeNull();
    expect((await store.get("s2", "t1"))!.changes.cells.r1.a).toBe("남의 것");
  });

  it("보내지 못하면 보관분을 남기고 남은 수를 돌려준다(로그아웃이 경고한다)", async () => {
    const { store, sync } = setup([myEntry("t1")], async () => ({ kind: "offline", message: "연결 없음" }));
    await put(store, "s1", "t1", "값");
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 1, unknown: false });
    expect(await store.listForStudent("s1")).toHaveLength(1); // 이어받은 저장기의 행으로 옮겨 간다
  });

  it("엔트리 목록을 읽지 못하면 아무것도 지우지 않고 남은 수를 돌려준다", async () => {
    const { store, sync } = setup({ kind: "error" });
    await put(store, "s1", "t1", "값");
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 1 });
    expect(await store.get("s1", "t1")).not.toBeNull();
  });

  it("이미 제출·채점된 엔트리의 보관분만 버리고 버린 변경 수를 알린다(사용자 결정 O)", async () => {
    const { store, sync, calls } = setup([myEntry("t2", { status: "submitted" }), myEntry("t3", { status: "graded" })]);
    await put(store, "s1", "t2", "제출됨");
    await store.put({ studentId: "s1", courseId: C, templateId: "t3", changes: setCell(setCell(emptyChanges(), "r1", "a", "x"), "r2", "a", "y"), updatedAt: 10 * PENDING_TTL_MS });
    expect(await sync.flushAll("s1", C)).toEqual({ remaining: 0, lost: 0, lostUnsaved: false, unknown: false, unstored: false, discarded: 3, sessionChanged: false });
    expect(calls).toEqual([]);
    expect(await store.listForStudent("s1")).toEqual([]);
  });

  it("내려간 템플릿(게시 취소·보관)의 보관분은 버리지 않고 남긴다(다시 열리면 보낸다)", async () => {
    const { store, sync, calls } = setup([]);
    await put(store, "s1", "gone", "남겨 둘 값");
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 1, discarded: 0 });
    expect(calls).toEqual([]);
    expect(await store.get("s1", "gone")).not.toBeNull();
  });

  it("보관분이 없으면 서버에 묻지 않는다", async () => {
    const { sync, fetchEntries } = setup([]);
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 0, unknown: false });
    expect(fetchEntries).not.toHaveBeenCalled();
  });

  it("다른 탭에서 학생이 바뀌었으면(session_changed) 보관분을 지우지 않고 알린다", async () => {
    const { store, sync } = setup({ kind: "session_changed" });
    await put(store, "s1", "t1", "A의 값");
    expect(await sync.flushAll("s1", C)).toMatchObject({ sessionChanged: true, remaining: 1 });
    expect(await store.get("s1", "t1")).not.toBeNull();
  });

  it("보내는 중 서버가 session_changed로 답해도 보관분은 남고 알린다", async () => {
    const { store, sync } = setup([myEntry("t1")], async () => ({ kind: "session_changed", message: "다른 학생" }));
    await put(store, "s1", "t1", "A의 값");
    expect(await sync.flushAll("s1", C)).toMatchObject({ sessionChanged: true, remaining: 1 });
  });

  it("보관소 목록을 읽지 못하면 남은 것을 알 수 없다고 알린다(unknown)", async () => {
    const store = createMemoryStore();
    store.listForStudent = async () => Promise.reject(new Error("blocked"));
    const { sync } = setup([], undefined, store);
    expect(await sync.flushAll("s1", C)).toMatchObject({ unknown: true });
  });

  it("보관소가 없으면(IndexedDB 불가) 열린 저장기의 미전송 변경 수를 남은 것으로 센다", async () => {
    const { sync, transport } = setup([], async () => ({ kind: "offline", message: "x" }), null);
    const confirmed: Confirmed = { id: "e1", version: 1, status: "draft", rows: [] };
    const held = sync.acquire("s1", "t1", () => new Autosaver({ studentId: "s1", courseId: C, templateId: "t1", confirmed, transport, store: null }));
    held.saver.edit((p) => setCell(p, "r1", "a", "값"));
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 1, unknown: false });
    held.release();
  });

  it("7일이 지난 보관분을 지운다", async () => {
    const { store, sync } = setup([]);
    const now = 10 * PENDING_TTL_MS;
    await put(store, "s1", "old", "옛", now - PENDING_TTL_MS - 1);
    await put(store, "s1", "new", "새", now - 1000);
    await sync.purgeExpired();
    expect((await store.listForStudent("s1")).map((r) => r.templateId)).toEqual(["new"]);
  });
});

describe("키마다 저장기 하나, flushAll 단일 실행", () => {
  it("같은 템플릿을 두 번 빌리면 같은 저장기이고, 마지막이 돌려주면 정리된다", async () => {
    const { sync, transport } = setup([]);
    const confirmed: Confirmed = { id: "e1", version: 1, status: "draft", rows: [] };
    let created = 0;
    const create = () => {
      created++;
      return new Autosaver({ studentId: "s1", courseId: C, templateId: "t1", confirmed, transport, store: null });
    };
    const a = sync.acquire("s1", "t1", create);
    const b = sync.acquire("s1", "t1", create);
    expect(a.saver).toBe(b.saver);
    expect(created).toBe(1);
    a.release();
    a.release(); // 두 번 돌려줘도 한 번으로 센다
    expect(sync.acquire("s1", "t1", create).saver).toBe(a.saver);
    b.release();
  });

  it("같은 템플릿이라도 다른 학생은 저장기를 나눠 쓰지 않고, 다른 학생의 저장기는 그 학생의 전송에 끼지 않는다", async () => {
    const { sync, transport, calls } = setup([myEntry("t1")]);
    const mk = (studentId: string) => () => new Autosaver({ studentId, courseId: C, templateId: "t1", confirmed: { id: "e-t1", version: 1, status: "draft", rows: [] }, transport, store: null });
    const a = sync.acquire("sA", "t1", mk("sA"));
    const b = sync.acquire("sB", "t1", mk("sB"));
    expect(a.saver).not.toBe(b.saver);
    a.saver.edit((p) => setCell(p, "r1", "a", "A의 값"));
    expect(b.saver.getSnapshot().rows).toEqual([]);
    expect(await sync.flushAll("sB", C)).toMatchObject({ remaining: 0 });
    expect(calls).toHaveLength(0); // B의 전송이 A의 저장기를 건드리지 않는다
    a.release();
    b.release();
  });

  it("열려 있는 그리드가 있는 템플릿의 보관분은 화면 없이 또 보내지 않는다", async () => {
    const { store, sync, calls, transport, fetchEntries } = setup([myEntry("t1")]);
    const confirmed: Confirmed = { id: "e-t1", version: 1, status: "draft", rows: [] };
    const held = sync.acquire("s1", "t1", () => new Autosaver({ studentId: "s1", courseId: C, templateId: "t1", confirmed, transport, store }));
    held.saver.edit((p) => setCell(p, "r1", "a", "쓰는 중"));
    expect(await sync.flushAll("s1", C)).toMatchObject({ remaining: 0 });
    expect(calls).toHaveLength(1);
    expect(fetchEntries).not.toHaveBeenCalled();
    held.release();
  });

  it("겹쳐 부르면 동시에 두 번 돌지 않고, 진행 중인 것이 끝난 뒤 한 번만 더 돈다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let running = 0;
    let peak = 0;
    const { store, sync, fetchEntries } = setup([myEntry("t1")]);
    fetchEntries.mockImplementation(async () => {
      running++;
      peak = Math.max(peak, running);
      await gate;
      running--;
      return { kind: "ok", entries: [myEntry("t1")] };
    });
    await put(store, "s1", "t1", "값");
    const first = sync.flushAll("s1", C);
    const second = sync.flushAll("s1", C);
    const third = sync.flushAll("s1", C);
    expect(second).toBe(third); // 대기 중인 한 번을 같이 쓴다
    release();
    await Promise.all([first, second, third]);
    expect(peak).toBe(1);
  });
});

describe("기기에 두지 못한 미전송 글(이슈 299)", () => {
  const full = () => Promise.reject(new Error("QuotaExceededError"));
  const cases: [string, Partial<PendingStore>][] = [
    ["쓰기만 실패(용량 초과)", { put: full, transact: full }],
    ["보관소를 열 수 없음", { get: full, put: full, remove: full, transact: full, listForStudent: full, purgeOlderThan: full }],
  ];

  it.each(cases)("%s: 남은 것으로 세고, 기기에 있다고 말하지 않는다", async (_, broken) => {
    const store = { ...createMemoryStore(), ...broken };
    const { sync, transport } = setup([myEntry("t1")], async () => ({ kind: "offline", message: "연결 없음" }), store);
    const { saver, release } = sync.acquire("s1", "t1", (owner) => new Autosaver({ ...owner, studentId: "s1", courseId: C, templateId: "t1", confirmed: { entryId: "e-t1", version: 1, status: "draft", rows: [] } as unknown as Confirmed, transport, store }));
    saver.edit((pending) => setCell(pending, "r1", "a", "화면에만 있는 글"));
    const outcome = await sync.flushAll("s1", C);
    release();
    expect(outcome).toMatchObject({ unstored: true });
    expect(outcome.remaining > 0 || outcome.unknown).toBe(true);
    for (const warning of [switchWarningFor(outcome), warningFor(outcome)]) {
      expect(warning).toContain("이 기기에 보관하지 못했을 수 있습니다. 먼저 복사해 두세요.");
      expect(warning).not.toMatch(/이 기기에 (보관되어 )?있습니다\. |보관되어 있습니다/);
    }
  });
});

describe("마지막 전송이 시간 안에 끝나지 않을 때(이슈 299)", () => {
  it("기기에 두지 못한 저장기가 있으면 그렇게 말하고, 없으면 복사를 권한다", () => {
    for (const warning of [switchWarningFor("unstored"), warningFor("unstored")]) {
      expect(warning).toContain("이 기기에 보관하지 못했을 수 있습니다. 먼저 복사해 두세요.");
      expect(warning).not.toContain("돌아오면");
      expect(warning).not.toContain("반을 옮기면");
    }
    expect(switchWarningFor("timeout")).toContain("먼저 복사해 두세요");
  });
});
