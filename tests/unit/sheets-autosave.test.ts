import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Autosaver, MESSAGES, type Confirmed, type Revalidated, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { addRow, emptyChanges, removeRow, setCell, type PendingChanges } from "@/modules/sheets/client/changes";
import { createMemoryStore } from "@/modules/sheets/client/offline-store";

const S = "student-1";
const C = "course-1";
const T = "template-1";

const entry = (over: Partial<Confirmed> = {}): Confirmed => ({ id: "e1", version: 1, status: "draft", rows: [], ...over });
const ok = (e: Confirmed): SendResult => ({ kind: "ok", entry: e });

type Call = { kind: "first" | "patch"; entryId?: string; version?: number; body: unknown };
/** 호출을 기록하고 미리 정한 결과를 차례로 돌려주는 전송. 다 쓰면 마지막 결과를 계속 준다. */
function fakeTransport(results: SendResult[] | ((call: Call, n: number) => SendResult)) {
  const calls: Call[] = [];
  const next = (call: Call): SendResult => {
    calls.push(call);
    const n = calls.length - 1;
    return typeof results === "function" ? results(call, n) : results[Math.min(n, results.length - 1)];
  };
  const transport: SaveTransport = {
    createFirst: async (_t, body) => next({ kind: "first", body }),
    patch: async (entryId, version, body) => next({ kind: "patch", entryId, version, body }),
  };
  return { transport, calls };
}

function make(options: { transport: SaveTransport; confirmed?: Confirmed; store?: ReturnType<typeof createMemoryStore> | null; refreshTemplate?: () => Promise<void>; revalidate?: (changes: PendingChanges) => Promise<Revalidated | null> }) {
  const store = options.store === undefined ? createMemoryStore() : options.store;
  const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: options.confirmed ?? entry(), transport: options.transport, store, refreshTemplate: options.refreshTemplate, revalidate: options.revalidate, now: () => 1_000 });
  return { saver, store };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** 서버의 지금 상태를 읽은 답(보관 행을 이어받기 전에 묻는다). */
const reads = (current: ReturnType<typeof entry>) => async () => ({ kind: "found" as const, entry: current, duePassed: false });

describe("자동 저장: 디바운스와 셀 이탈", () => {
  it("변경 2초 뒤에 바뀐 셀만 If-Match 버전과 함께 보낸다", async () => {
    const { transport, calls } = fakeTransport([ok(entry({ version: 2, rows: [{ id: "r1", cells: { a: "안녕" } }] }))]);
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "안"));
    saver.edit((p) => setCell(p, "r1", "a", "안녕"));
    expect(saver.getSnapshot().state).toBe("dirty");
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await saver.settled();
    expect(calls).toEqual([{ kind: "patch", entryId: "e1", version: 1, body: { cells: [{ rowId: "r1", key: "a", value: "안녕" }] } }]);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false, entry: { version: 2 } });
  });

  it("마지막 변경에서부터 2초를 센다(디바운스)", async () => {
    const { transport, calls } = fakeTransport([ok(entry({ version: 2 }))]);
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    await vi.advanceTimersByTimeAsync(1500);
    saver.edit((p) => setCell(p, "r1", "a", "12"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    await saver.settled();
    expect(calls).toHaveLength(1);
  });

  it("셀을 떠나면(blur) 기다리지 않고 바로 보낸다", async () => {
    const { transport, calls } = fakeTransport([ok(entry({ version: 2 }))]);
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "x"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot().state).toBe("saved");
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(1); // 디바운스 타이머가 남아 다시 보내지 않는다
  });

  it("바뀐 것이 없으면 blur가 아무것도 보내지 않는다", async () => {
    const { transport, calls } = fakeTransport([ok(entry())]);
    const { saver } = make({ transport });
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(0);
  });

  it("저장하는 동안의 변경은 다음 묶음으로 보낸다(보내는 중인 것을 건드리지 않는다)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: Call[] = [];
    const transport: SaveTransport = {
      createFirst: async () => ok(entry()),
      patch: async (entryId, version, body) => {
        calls.push({ kind: "patch", entryId, version, body });
        if (calls.length === 1) await gate;
        return ok(entry({ version: version + 1 }));
      },
    };
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "하나"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(0);
    expect(saver.getSnapshot().state).toBe("saving");
    saver.edit((p) => setCell(p, "r1", "b", "둘"));
    expect(saver.getSnapshot().state).toBe("saving");
    release();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("dirty"); // 둘은 아직 보내지 않았다
    await vi.advanceTimersByTimeAsync(2000);
    await saver.settled();
    expect(calls.map((c) => [c.version, c.body])).toEqual([
      [1, { cells: [{ rowId: "r1", key: "a", value: "하나" }] }],
      [2, { cells: [{ rowId: "r1", key: "b", value: "둘" }] }],
    ]);
    expect(saver.getSnapshot().state).toBe("saved");
  });

  it("화면용 행은 서버 내용 위에 아직 보내지 않은 변경을 얹은 것이다", () => {
    const { transport } = fakeTransport([ok(entry())]);
    const { saver } = make({ transport, confirmed: entry({ rows: [{ id: "r1", cells: { a: "서버" } }] }) });
    saver.edit((p) => setCell(p, "r1", "b", "내것"));
    expect(saver.getSnapshot().rows).toEqual([{ id: "r1", cells: { a: "서버", b: "내것" } }]);
  });
});

describe("첫 저장", () => {
  it("엔트리가 없으면 POST로 보내고 받은 id·버전으로 이어서 PATCH한다", async () => {
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? ok(entry({ id: "new", version: 1 })) : ok(entry({ id: "new", version: 2 }))));
    const { saver } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }) });
    saver.edit((p) => setCell(p, "r1", "a", "첫"));
    saver.blur();
    await saver.settled();
    saver.edit((p) => setCell(p, "r1", "a", "둘"));
    saver.blur();
    await saver.settled();
    expect(calls.map((c) => [c.kind, c.entryId, c.version])).toEqual([["first", undefined, undefined], ["patch", "new", 1]]);
  });

  it("내용이 없는 첫 저장의 200 empty(id null)는 저장 완료로 보고 다음에도 POST한다", async () => {
    const { transport, calls } = fakeTransport([ok(entry({ id: null, version: 0, status: "empty" }))]);
    const { saver, store } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }) });
    saver.edit((p) => setCell(p, "r1", "a", null));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(await store!.get(S, T)).toBeNull();
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(calls.map((c) => c.kind)).toEqual(["first", "first"]);
  });

  it("첫 저장 경쟁의 409(current에 id가 있다)는 current 위에 다시 얹어 PATCH한다", async () => {
    const current = entry({ id: "other", version: 3, rows: [{ id: "r2", cells: { a: "다른 기기" } }] });
    const { transport, calls } = fakeTransport((c) => (c.kind === "first" ? { kind: "conflict", current } : ok(entry({ id: "other", version: 4 }))));
    const { saver } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }) });
    saver.edit((p) => setCell(p, "r1", "a", "내 값"));
    saver.blur();
    await saver.settled();
    expect(calls.map((c) => [c.kind, c.entryId, c.version])).toEqual([["first", undefined, undefined], ["patch", "other", 3]]);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "a", value: "내 값" }] });
  });
});

describe("409 version_conflict: 병합", () => {
  it("다른 칸이 바뀐 것이면 current 위에 자기 변경을 다시 적용해 새 버전으로 바로 다시 보낸다", async () => {
    const current = entry({ version: 5, rows: [{ id: "r1", cells: { z: "남의 셀" } }] });
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "conflict", current } : ok(entry({ version: 6 }))));
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "내 값"));
    saver.blur();
    await saver.settled();
    expect(calls.map((c) => c.version)).toEqual([1, 5]);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "a", value: "내 값" }] }); // 겹치지 않으면 묻지 않는다
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", message: null, entry: { version: 6 } });
  });

  it("같은 칸이 바뀌었으면 말없이 덮지 않고 묻는다", async () => {
    const current = entry({ version: 5, rows: [{ id: "r1", cells: { a: "다른 곳" } }] });
    const { transport, calls } = fakeTransport(() => ({ kind: "conflict", current }));
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "내 값"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ choice: true, state: "conflict", message: MESSAGES.choiceDraft });
  });

  it("답을 못 받은 내 저장이 서버에 있으면 묻지 않는다", async () => {
    const applied = entry({ version: 2, rows: [{ id: "r1", cells: { a: "첫" } }] });
    const results: SendResult[] = [{ kind: "offline", message: "끊김" }, { kind: "conflict", current: applied }, ok(entry({ version: 3 }))];
    const { transport } = fakeTransport(() => results.shift()!);
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "첫"));
    await saver.flush();
    saver.edit((p) => setCell(p, "r1", "a", "첫 번째"));
    await saver.flush();
    expect(saver.getSnapshot()).toMatchObject({ choice: false, state: "saved" });
    expect(results).toEqual([]);
  });

  it("충돌 중에 낸 변경도 함께 다시 보낸다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: Call[] = [];
    const transport: SaveTransport = {
      createFirst: async () => ok(entry()),
      patch: async (entryId, version, body) => {
        calls.push({ kind: "patch", entryId, version, body });
        if (calls.length === 1) {
          await gate;
          return { kind: "conflict", current: entry({ version: 4 }) };
        }
        return ok(entry({ version: 5 }));
      },
    };
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(0);
    saver.edit((p) => setCell(p, "r1", "b", "2"));
    release();
    await saver.settled();
    expect(calls[1].version).toBe(4);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "a", value: "1" }, { rowId: "r1", key: "b", value: "2" }] });
  });

  it("행 추가·삭제도 current 위에 다시 보낸다(멱등)", async () => {
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "conflict", current: entry({ version: 2 }) } : ok(entry({ version: 3 }))));
    const { saver } = make({ transport, confirmed: entry({ rows: [{ id: "old", cells: { a: "x" } }] }) });
    saver.edit((p) => addRow(p, "n1"));
    saver.edit((p) => removeRow(p, "old"));
    saver.blur();
    await saver.settled();
    expect(calls[1].body).toEqual({ cells: [], rows: { add: [{ id: "n1" }], remove: ["old"] } });
  });

  it("3번 연속 409이면 멈추고 충돌 상태로 두며 보관분을 지우지 않는다", async () => {
    const { transport, calls } = fakeTransport((_c, n) => ({ kind: "conflict", current: entry({ version: 10 + n }) }));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "내 값"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(3);
    expect(saver.getSnapshot()).toMatchObject({ state: "conflict", unsaved: true });
    expect((await store!.get(S, T))!.changes.cells).toEqual({ r1: { a: "내 값" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3); // 스스로 다시 시도하지 않는다
  });

  it("충돌로 멈춘 뒤 '다시 시도'는 처음부터 다시 3번까지 시도한다", async () => {
    let conflicts = true;
    const { transport, calls } = fakeTransport((_c, n) => (conflicts ? { kind: "conflict", current: entry({ version: 10 + n }) } : ok(entry({ version: 99 }))));
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("conflict");
    conflicts = false;
    await saver.retry();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(calls).toHaveLength(4);
  });

  it("current가 제출·채점된 상태이면 다시 보내지 않고 읽기 전용이 된다", async () => {
    const { transport, calls } = fakeTransport([{ kind: "conflict", current: entry({ version: 3, status: "submitted" }) }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", readOnly: true });
    expect(await store!.get(S, T)).toBeNull();
  });
});

describe("409 template_stale", () => {
  it("템플릿을 다시 읽고 같은 변경을 다시 보낸다", async () => {
    const refresh = vi.fn(async () => {});
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "template_stale" } : ok(entry({ id: "e9", version: 1 }))));
    const { saver } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }), refreshTemplate: refresh });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.kind)).toEqual(["first", "first"]);
    expect(calls[1].body).toEqual(calls[0].body);
    expect(saver.getSnapshot().state).toBe("saved");
  });

  it("계속 stale이면 멈추고 거부 상태로 둔다(무한 반복 없음)", async () => {
    const refresh = vi.fn(async () => {});
    const { transport, calls } = fakeTransport([{ kind: "template_stale" }]);
    const { saver } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }), refreshTemplate: refresh });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(3);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "rejected", unsaved: true });
  });

  it("템플릿을 다시 읽지 못하면 오프라인으로 보관한다", async () => {
    const { transport } = fakeTransport([{ kind: "template_stale" }]);
    const { saver, store } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }), refreshTemplate: async () => Promise.reject(new Error("net")) });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("offline");
    expect(await store!.get(S, T)).not.toBeNull();
  });
});

describe("template_stale 뒤 템플릿을 읽지 못한 때", () => {
  it("offline으로 두고 잠시 뒤 다시 보낸다", async () => {
    vi.useFakeTimers();
    try {
      const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "template_stale" } : ok(entry({ id: "e9", version: 1 }))));
      const { saver } = make({ transport, confirmed: entry({ id: null, version: 0, status: "empty" }), refreshTemplate: async () => Promise.reject(new Error("net")) });
      saver.edit((p) => setCell(p, "r1", "a", "A"));
      await saver.flush();
      expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.offline });
      await vi.advanceTimersByTimeAsync(15_000);
      await saver.settled();
      expect(calls).toHaveLength(2);
      expect(saver.getSnapshot()).toMatchObject({ state: "saved" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("오프라인·보관", () => {
  it("네트워크 실패는 보관하고 오프라인 상태가 되며, 15초 뒤 다시 시도해 성공하면 보관분을 지운다", async () => {
    let online = false;
    const { transport, calls } = fakeTransport(() => (online ? ok(entry({ version: 2 })) : { kind: "offline", message: "연결 없음" }));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", unsaved: true });
    expect(await store!.get(S, T)).toMatchObject({ studentId: S, courseId: C, templateId: T, changes: { cells: { r1: { a: "값" } } } });
    online = true;
    await vi.advanceTimersByTimeAsync(15_000);
    await saver.settled();
    expect(calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(await store!.get(S, T)).toBeNull();
  });

  it("온라인 복귀 때 retry()로 바로 다시 보낸다", async () => {
    let online = false;
    const { transport } = fakeTransport(() => (online ? ok(entry({ version: 2 })) : { kind: "offline", message: "" }));
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    online = true;
    await saver.retry();
    expect(saver.getSnapshot().state).toBe("saved");
  });

  it("전송이 던져도 오프라인으로 보관한다", async () => {
    const transport: SaveTransport = { createFirst: async () => Promise.reject(new Error("x")), patch: async () => Promise.reject(new Error("x")) };
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("offline");
    expect(await store!.get(S, T)).not.toBeNull();
  });

  it("변경은 보내기 전에도 기기에 보관한다(새로고침으로 잃지 않는다). 서버가 확인하면 지운다", async () => {
    const { transport } = fakeTransport([ok(entry({ version: 2 }))]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    await saver.settled();
    expect((await store!.get(S, T))!.changes.cells).toEqual({ r1: { a: "값" } });
    saver.blur();
    await saver.settled();
    expect(await store!.get(S, T)).toBeNull();
  });

  it("보관 저장소가 없거나 쓰기가 실패해도 저장은 계속된다", async () => {
    const broken = createMemoryStore();
    broken.put = async () => Promise.reject(new Error("quota"));
    for (const store of [null, broken]) {
      const { transport, calls } = fakeTransport([ok(entry({ version: 2 }))]);
      const { saver } = make({ transport, store });
      saver.edit((p) => setCell(p, "r1", "a", "값"));
      saver.blur();
      await saver.settled();
      expect(calls).toHaveLength(1);
      expect(saver.getSnapshot().state).toBe("saved");
    }
  });

  it("보관분으로 시작하면 서버 내용 위에 올려 다시 보낸다", async () => {
    const { transport, calls } = fakeTransport([ok(entry({ version: 2 }))]);
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, changes: setCell(emptyChanges(), "r1", "b", "보관"), updatedAt: 1 });
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: entry({ rows: [{ id: "r1", cells: { a: "서버" } }] }), transport, store, checkDeadline: reads(entry({ rows: [{ id: "r1", cells: { a: "서버" } }] })) });
    const done = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(calls[0].body).toEqual({ cells: [{ rowId: "r1", key: "b", value: "보관" }] });
  });
});

describe("쓸 수 없는 상태", () => {
  it("423은 closed로 두고 보관분을 남긴다", async () => {
    const { transport } = fakeTransport([{ kind: "closed", message: "닫힘" }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", unsaved: true, readOnly: false });
    expect(await store!.get(S, T)).not.toBeNull();
  });

  it("제출·채점된 엔트리(locked)는 보관분을 버리고 몇 개를 버렸는지 알린다. 이후 편집은 거부된다(사용자 결정 O)", async () => {
    const { transport } = fakeTransport([{ kind: "locked", message: "제출함" }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(setCell(p, "r1", "a", "값"), "r2", "a", "값2"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", readOnly: true, unsaved: false, message: "제출함", notice: "보내지 못한 변경 2개를 버렸습니다. 이미 제출한 기록은 고칠 수 없습니다." });
    expect(await store!.get(S, T)).toBeNull();
    expect(saver.edit((p) => setCell(p, "r1", "a", "또"))).toBe(false);
  });

  it("400·413은 rejected로 두고 보관분을 남기며, 다음 변경에서 다시 시도한다", async () => {
    let reject = true;
    const { transport, calls } = fakeTransport(() => (reject ? { kind: "rejected", message: "행은 500개까지" } : ok(entry({ version: 2 }))));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "rejected", message: "행은 500개까지" });
    expect(await store!.get(S, T)).not.toBeNull();
    reject = false;
    saver.edit((p) => setCell(p, "r1", "a", "고침"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("saved");
    expect(calls).toHaveLength(2);
  });

  it("제출·채점된 엔트리로 시작하면 읽기 전용이고 보관분은 지운다", async () => {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, changes: setCell(emptyChanges(), "r1", "a", "옛"), updatedAt: 1 });
    const { transport } = fakeTransport([ok(entry())]);
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: entry({ status: "submitted" }), transport, store, checkDeadline: reads(entry({ status: "submitted" })) });
    await saver.flush();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", readOnly: true });
    expect(await store.get(S, T)).toBeNull();
    expect(saver.getSnapshot().notice).toContain("1개를 버렸습니다");
  });

  it("setConfirmed로 제출된 엔트리를 받으면 읽기 전용이 된다", () => {
    const { transport } = fakeTransport([ok(entry())]);
    const { saver } = make({ transport });
    saver.setConfirmed(entry({ version: 7, status: "submitted" }));
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", readOnly: true, entry: { version: 7, status: "submitted" } });
  });
});


describe("보관분 폐기는 제출·채점된 경우뿐(사용자 결정 O)", () => {
  it("게시 취소·보관·읽기 전용 409·그 밖의 403(closed)은 보관을 유지한 채 멈추고, 다시 열리면 다음 전송 때 보낸다", async () => {
    let open = false;
    const { transport, calls } = fakeTransport(() => (open ? ok(entry({ version: 2 })) : { kind: "closed", message: "게시가 취소됐습니다." }));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", unsaved: true, notice: null });
    expect(await store!.get(S, T)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1); // 스스로 두드리지 않는다
    open = true;
    await saver.retry();
    expect(saver.getSnapshot().state).toBe("saved");
    expect(await store!.get(S, T)).toBeNull();
  });
});

describe("무효가 된 값(사용자 결정 P, M2)", () => {
  const dropped = (key: string) => ({ rowId: "r1", key, label: "소감", text: "옛 값", reason: "열이 없어졌습니다." });

  it("셀 오류 400이면 템플릿을 다시 읽고 무효 셀만 떼어 낸 채 나머지를 보낸다. 떼어 낸 값은 닫을 때까지 남는다", async () => {
    const revalidate = vi.fn(async (changes: PendingChanges): Promise<Revalidated> => {
      const kept = { ...changes, cells: { r1: { name: changes.cells.r1.name } } };
      return { changes: kept, dropped: [dropped("memo")] };
    });
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "invalid_cells", message: "memo 열이 없습니다." } : ok(entry({ version: 2 }))));
    const { saver, store } = make({ transport, revalidate });
    saver.edit((p) => setCell(setCell(p, "r1", "memo", "옛 값"), "r1", "name", "홍길동"));
    saver.blur();
    await saver.settled();
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "name", value: "홍길동" }] });
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false, dropped: [dropped("memo")] });
    expect(await store!.listForStudent(S)).toMatchObject([{ changes: emptyChanges(), lost: dropped("memo") }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saver.getSnapshot().dropped).toEqual([dropped("memo")]);
  });

  it("템플릿을 다시 읽는 동안 쓴 변경은 사라지지 않고 함께 보낸다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const revalidate = async (changes: PendingChanges): Promise<Revalidated> => {
      await gate;
      return { changes: { ...changes, cells: { r1: { name: changes.cells.r1.name } } }, dropped: [dropped("memo")] };
    };
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "invalid_cells", message: "x" } : ok(entry({ version: 2 }))));
    const { saver } = make({ transport, revalidate });
    saver.edit((p) => setCell(setCell(p, "r1", "memo", "옛"), "r1", "name", "첫"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(0);
    saver.edit((p) => setCell(p, "r2", "name", "읽는 동안 쓴 값"));
    release();
    await saver.settled();
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "name", value: "첫" }, { rowId: "r2", key: "name", value: "읽는 동안 쓴 값" }] });
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
  });

  it("무효 셀 하나가 있어도 다른 셀을 고치면 계속 저장된다(영구 정지 없음)", async () => {
    let schemaOk = false;
    const revalidate = async (changes: PendingChanges): Promise<Revalidated> => ({ changes: { ...changes, cells: Object.fromEntries(Object.entries(changes.cells).map(([r, c]) => [r, Object.fromEntries(Object.entries(c).filter(([k]) => k !== "memo"))])) }, dropped: [dropped("memo")] });
    const { transport, calls } = fakeTransport((c) => (!schemaOk && JSON.stringify(c.body).includes("memo") ? { kind: "invalid_cells", message: "x" } : ok(entry({ version: 2 }))));
    const { saver } = make({ transport, revalidate });
    saver.edit((p) => setCell(p, "r1", "memo", "옛 값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved" }); // 떼어 낸 뒤 보낼 것이 없다
    saver.edit((p) => setCell(p, "r1", "name", "다른 셀"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("saved");
    expect(calls.some((c) => JSON.stringify(c.body).includes("다른 셀"))).toBe(true);
    schemaOk = true;
  });

  it("다시 검사해도 떼어 낼 것이 없는데 서버가 거부하면 안내를 보이고 멈춘다(한 번만 다시 검사)", async () => {
    const revalidate = vi.fn(async (changes: PendingChanges): Promise<Revalidated> => ({ changes, dropped: [] }));
    const { transport, calls } = fakeTransport([{ kind: "invalid_cells", message: "알 수 없는 오류" }]);
    const { saver, store } = make({ transport, revalidate });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "rejected", unsaved: true, message: "알 수 없는 오류" });
    expect(await store!.get(S, T)).not.toBeNull();
  });

  it("다시 검사해도 더 뗄 것이 없는데 거부되면 반복하지 않는다", async () => {
    const revalidate = vi.fn(async (changes: PendingChanges): Promise<Revalidated> => ({ changes, dropped: [dropped("x")] }));
    const { transport, calls } = fakeTransport([{ kind: "invalid_cells", message: "계속 거부" }]);
    const { saver } = make({ transport, revalidate });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(revalidate).toHaveBeenCalledTimes(2); // 두 번째는 뗄 것이 더 있는지 보는 검사
    expect(calls).toHaveLength(2);
    expect(saver.getSnapshot().state).toBe("rejected");
  });

  it("템플릿을 다시 읽지 못하면 오프라인으로 보관한다", async () => {
    const { transport } = fakeTransport([{ kind: "invalid_cells", message: "x" }]);
    const { saver, store } = make({ transport, revalidate: async () => null });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot().state).toBe("offline");
    expect(await store!.get(S, T)).not.toBeNull();
  });
});

describe("다른 탭에서 학생이 바뀜(session_changed, M1)", () => {
  it("저장기를 멈추고 보관분은 지우지 않으며 편집·재시도·전송을 하지 않는다", async () => {
    const { transport, calls } = fakeTransport([{ kind: "session_changed", message: "다른 학생" }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "A의 값"));
    saver.blur();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "session_changed", readOnly: true, unsaved: true });
    expect(saver.getSnapshot().message).toContain("새로 고침");
    expect((await store!.get(S, T))!.changes.cells).toEqual({ r1: { a: "A의 값" } });
    expect(saver.edit((p) => setCell(p, "r1", "a", "또"))).toBe(false);
    await saver.retry();
    await saver.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it("화면이 먼저 알아챈 경우(stopForSessionChange)도 같다", async () => {
    const { transport, calls } = fakeTransport([ok(entry())]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "값"));
    saver.stopForSessionChange();
    await saver.settled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(0);
    expect(saver.getSnapshot().state).toBe("session_changed");
    expect(await store!.get(S, T)).not.toBeNull();
  });
});

describe("정리와 중단", () => {
  it("dispose 뒤에는 타이머를 다시 걸지 않는다(저장 중이던 것이 끝나도)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: Call[] = [];
    const transport: SaveTransport = {
      createFirst: async () => ok(entry()),
      patch: async (entryId, version, body) => {
        calls.push({ kind: "patch", entryId, version, body });
        await gate;
        return ok(entry({ version: version + 1 }));
      },
    };
    const { saver } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(0);
    saver.edit((p) => setCell(p, "r1", "b", "2")); // 보내는 중에 쓴 것
    saver.dispose();
    release();
    await saver.settled();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it("시간 초과로 중단된 신호는 그 저장 한 번에만 쓰이고, 이어서 입력하면 다시 저장된다", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const transport: SaveTransport = {
      createFirst: async () => ok(entry()),
      patch: async (_e, version, _b, signal) => {
        signals.push(signal);
        return signal?.aborted ? { kind: "offline", message: "중단" } : ok(entry({ version: version + 1 }));
      },
    };
    const { saver } = make({ transport });
    const controller = new AbortController();
    controller.abort(); // 로그아웃 훅이 시간 초과로 중단한 뒤 사용자가 로그아웃을 취소했다
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    await saver.retry(controller.signal);
    saver.edit((p) => setCell(p, "r1", "a", "2"));
    saver.blur();
    await saver.settled();
    expect(signals.at(-1)?.aborted).toBe(false);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
  });

  it("flush·retry에 준 중단 신호가 전송에 전달된다", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const transport: SaveTransport = {
      createFirst: async () => ok(entry()),
      patch: async (_e, version, _b, signal) => {
        controller.abort(); // 보내는 중에 끊으면 전송이 받은 신호도 끊긴다
        signals.push(signal);
        return ok(entry({ version: version + 1 }));
      },
    };
    const { saver } = make({ transport });
    const controller = new AbortController();
    saver.edit((p) => setCell(p, "r1", "a", "1"));
    await saver.retry(controller.signal);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });
});

describe("서버가 거부한 사진 id (invalid_attachments, 이슈 109)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  it("그 id만 보관분의 사진 칸에서 빼고 글자와 남은 사진은 그대로 보낸다. 빠진 사진은 잠깐 알린다", async () => {
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "invalid_attachments", ids: [A], message: "사진이 이 칸에 올린 것이 아닙니다." } : ok(entry({ version: 2 }))));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(setCell(p, "r1", "memo", "글자"), "r1", "photo", [A, B]));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "memo", value: "글자" }, { rowId: "r1", key: "photo", value: [B] }] });
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(saver.getSnapshot().dropped).toEqual([{ rowId: "r1", key: "photo", label: "photo", text: "사진 1장", reason: "사진 1장을 다시 올려 주세요", kind: "photo" }]);
    expect(await store!.get(S, T)).toBeNull();
  });

  it("사진이 모두 빠지면 그 칸을 지우는 변경(null)이 되고 글자는 저장된다", async () => {
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "invalid_attachments", ids: [A], message: "x" } : ok(entry({ version: 2 }))));
    const { saver } = make({ transport });
    saver.edit((p) => setCell(setCell(p, "r1", "memo", "글자"), "r1", "photo", [A]));
    saver.blur();
    await saver.settled();
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "memo", value: "글자" }, { rowId: "r1", key: "photo", value: null }] });
    expect(saver.getSnapshot().state).toBe("saved");
  });

  it("보관분에 없는 id를 알려 오면 무한히 다시 보내지 않고 멈춘다(rejected, 보관 유지)", async () => {
    const { transport, calls } = fakeTransport([{ kind: "invalid_attachments", ids: [A], message: "문제" }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "memo", "글자"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "rejected", unsaved: true });
    expect(await store!.get(S, T)).not.toBeNull();
  });
});

describe("서버가 거부한 문항 id (invalid_problems, 이슈 110)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  it("그 문항을 고른 셀 변경만 보관분에서 떼고 나머지는 그대로 보낸다. 뗀 셀은 잠깐 알린다", async () => {
    const { transport, calls } = fakeTransport((_c, n) => (n === 0 ? { kind: "invalid_problems", ids: [A], message: "비공개" } : ok(entry({ version: 2 }))));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(setCell(setCell(p, "r1", "memo", "글자"), "r1", "ref", { id: A }), "r2", "ref", { id: B }));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({ cells: [{ rowId: "r1", key: "memo", value: "글자" }, { rowId: "r2", key: "ref", value: { id: B } }] });
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(saver.getSnapshot().dropped).toEqual([{ rowId: "r1", key: "ref", label: "ref", text: "연습문제", reason: expect.stringContaining("고를 수 없습니다"), kind: "problem" }]);
    expect(await store!.get(S, T)).toBeNull();
  });

  it("보관분에 없는 id를 알려 오면 무한히 다시 보내지 않고 멈춘다(rejected, 보관 유지)", async () => {
    const { transport, calls } = fakeTransport([{ kind: "invalid_problems", ids: [A], message: "문제" }]);
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "memo", "글자"));
    saver.blur();
    await saver.settled();
    expect(calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "rejected", unsaved: true });
    expect(await store!.get(S, T)).not.toBeNull();
  });
});

describe("응답이 오지 않는 저장(이슈 330)", () => {
  const hang = () => new Promise<never>(() => {});
  const row = (a: string) => [{ id: "r1", cells: { a } }];
  const stored = async (store: ReturnType<typeof createMemoryStore>) => JSON.stringify(await store.get(S, T));

  /** 첫 요청은 답하지 않는다. 서버가 그것을 처리했는지는 뒤의 답(results)이 말한다. */
  function lostThen(...results: SendResult[]) {
    const calls: (Call & { signal?: AbortSignal })[] = [];
    const next = (call: Call & { signal?: AbortSignal }) => (calls.push(call) === 1 ? hang() : Promise.resolve(results[Math.min(calls.length - 2, results.length - 1)]));
    const transport: SaveTransport = {
      createFirst: (_t, body, signal) => next({ kind: "first", body, signal }),
      patch: (entryId, version, body, signal) => next({ kind: "patch", entryId, version, body, signal }),
    };
    return { transport, calls };
  }

  it("20초가 지나면 요청을 끊고 보관 안내를 띄운 뒤 15초마다 스스로 다시 보낸다", async () => {
    const { transport, calls } = lostThen(ok(entry({ version: 2, rows: row("처음") })));
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "처음"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(saver.getSnapshot().state).toBe("saving");
    expect(calls[0].signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.offline, unsaved: true });
    expect(await stored(store!)).toContain("처음");

    await vi.advanceTimersByTimeAsync(15_000);
    await saver.settled();
    expect(calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(await store!.get(S, T)).toBeNull();
  });

  it("계속 답이 없으면 다시 보내는 동안에도 안내가 남고, 그 사이 이어 쓴 글도 보관한다", async () => {
    let sent = 0;
    const transport: SaveTransport = { createFirst: hang, patch: () => (sent++, hang()) };
    const { saver, store } = make({ transport });
    saver.edit((p) => setCell(p, "r1", "a", "처음"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(5_000);
    saver.edit((p) => setCell(p, "r1", "a", "처음 이어"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await stored(store!)).toContain("처음 이어");
    await vi.advanceTimersByTimeAsync(15_000); // 그사이 저장을 다시 청했으니 바로 다시 보낸다
    expect(sent).toBe(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.offline });
    saver.edit((p) => setCell(p, "r1", "a", "처음 이어 더"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.offline, unsaved: true });
    expect(await stored(store!)).toContain("처음 이어 더");
    saver.dispose();
  });

  for (const first of [false, true]) {
    it(`서버가 늦게 처리한 ${first ? "첫 저장" : "저장"}과 다시 보내기가 겹쳐도 그 뒤에 쓴 글이 남고 묻지 않는다`, async () => {
      const applied = entry({ version: first ? 1 : 2, rows: row("처음") });
      const { transport, calls } = lostThen({ kind: "conflict", current: applied }, ok(entry({ version: applied.version + 1, rows: row("처음 이어") })));
      const { saver } = make({ transport, confirmed: first ? entry({ id: null, version: 0, status: "empty" }) : entry() });
      saver.edit((p) => setCell(p, "r1", "a", "처음"));
      saver.blur();
      await vi.advanceTimersByTimeAsync(0);
      saver.edit((p) => setCell(p, "r1", "a", "처음 이어"));
      await vi.advanceTimersByTimeAsync(35_000);
      await saver.settled();
      expect(calls.map((c) => [c.kind, c.version])).toEqual([[first ? "first" : "patch", first ? undefined : 1], [first ? "first" : "patch", first ? undefined : 1], ["patch", applied.version]]);
      expect(calls[2].body).toEqual({ cells: [{ rowId: "r1", key: "a", value: "처음 이어" }] });
      expect(saver.getSnapshot()).toMatchObject({ choice: false, state: "saved", message: null });
    });
  }

  it("마감 전에 서버가 받았는데 답이 없었고 다시 보낼 때 마감이면, 보관한 채 두고 다시 열리면 묻지 않고 정리한다", async () => {
    const applied = entry({ version: 2, rows: row("처음") });
    const { transport } = lostThen({ kind: "deadline", message: MESSAGES.deadline });
    const store = createMemoryStore();
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: entry(), transport, store, checkDeadline: reads(applied), now: () => 1_000 });
    saver.edit((p) => setCell(p, "r1", "a", "처음"));
    saver.blur();
    await vi.advanceTimersByTimeAsync(35_000);
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", unsaved: true });
    expect(await stored(store)).toContain("처음");
    await saver.retry(); // 마감이 연장됐다
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
  });

  it("마감을 묻는 읽기에 답이 없어도 저장기가 멈춰 있지 않는다", async () => {
    const { transport } = fakeTransport([{ kind: "deadline", message: MESSAGES.deadline }]);
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: entry(), transport, store: createMemoryStore(), checkDeadline: hang });
    saver.edit((p) => setCell(p, "r1", "a", "글"));
    await saver.flush();
    const again = saver.retry();
    await vi.advanceTimersByTimeAsync(20_000);
    await again;
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.unchecked, unsaved: true });
    saver.dispose();
  });
});
