// 여러 탭이 한 기기 보관소를 쓰는 일(이슈 237, ADR 0022): 어떤 탭도 자기가 읽거나 쓰지 않은 글을 지우거나 덮어쓰지 않는다.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { Autosaver, MESSAGES, type Confirmed, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell, type ChangeBody, type PendingChanges } from "@/modules/sheets/client/changes";
import { PendingSync } from "@/modules/sheets/client/sync";
import { createIndexedDbStore, createMemoryStore, type PendingStore } from "@/modules/sheets/client/offline-store";
import { browserWriterLocks } from "@/modules/sheets/client/writer-locks";

const S = "s1";
const C = "c1";
const T = "t1";
const NEVER = 1_000_000_000;

/** 서버 하나와 그 서버를 쓰는 탭들. 보관소와 잠금을 함께 쓴다. */
function world(store: PendingStore = createMemoryStore()) {
  const server = { version: 1, cells: {} as Record<string, unknown>, history: new Set<unknown>(), net: true, closed: null as null | "closed" | "deadline", status: "draft" as Confirmed["status"], gone: new Set<string>() };
  const alive = new Set<string>();
  const tick = async (n: number) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const confirmed = (): Confirmed => ({ id: "e1", version: server.version, status: server.status, rows: [{ id: "r1", cells: { ...server.cells } }] });
  let delay = () => 1;
  const patch = async (_id: string, version: number, body: ChangeBody): Promise<SendResult> => {
    await tick(delay());
    if (!server.net) return { kind: "offline", message: "끊김" };
    if (server.closed === "closed") return { kind: "closed", message: "닫힘" };
    if (server.closed === "deadline") return { kind: "deadline", message: MESSAGES.deadline };
    if (version !== server.version) return { kind: "conflict", current: confirmed() };
    if (body.cells.some((c) => server.gone.has(c.key))) return { kind: "invalid_cells", message: "열이 없습니다." };
    for (const { key, value } of body.cells) {
      server.cells[key] = value;
      server.history.add(value);
    }
    server.version++;
    return { kind: "ok", entry: confirmed() };
  };
  const transport: SaveTransport = { createFirst: (_t, body) => patch("e1", server.version, body), patch };
  /** 없어진 열의 변경을 떼어 낸다 */
  const checkColumns = (changes: PendingChanges) => {
    const kept = emptyChanges();
    const dropped = [];
    for (const [rowId, row] of Object.entries(changes.cells))
      for (const [key, value] of Object.entries(row)) {
        if (server.gone.has(key)) dropped.push({ rowId, key, label: key, text: String(value), reason: "열이 없어졌습니다." });
        else kept.cells[rowId] = { ...kept.cells[rowId], [key]: value };
      }
    return { changes: kept, dropped };
  };
  let writers = 0;
  let clock = 0;
  const open = (options: { writer?: string; locks?: boolean; store?: PendingStore; confirmed?: Confirmed } = {}) => {
    const writer = options.writer ?? `w${++writers}`;
    const locks = options.locks ?? true;
    if (locks) alive.add(writer);
    const saver = new Autosaver({
      studentId: S,
      courseId: C,
      templateId: T,
      writer,
      confirmed: options.confirmed ?? confirmed(),
      transport,
      store: options.store ?? store,
      revalidate: async (changes) => checkColumns(changes),
      validate: (changes) => checkColumns(changes),
      alive: locks ? async () => new Set(alive) : undefined,
      unlock: () => void alive.delete(writer),
      checkDeadline: async () => (server.net ? { kind: "found", entry: confirmed(), duePassed: server.closed === "deadline" } : { kind: "unreachable" }),
      debounceMs: NEVER,
      offlineRetryMs: NEVER,
      recheckMs: NEVER,
      now: () => ++clock,
    });
    const close = async () => {
      await saver.settled();
      saver.dispose();
      alive.delete(writer);
    };
    const write = async (key: string, value: unknown) => {
      const accepted = saver.edit((p) => setCell(p, "r1", key, value));
      await saver.settled();
      return accepted;
    };
    const flush = async () => {
      await saver.retry();
      await saver.settled();
    };
    return { saver, writer, close, write, flush, screen: () => saver.getSnapshot().rows.find((r) => r.id === "r1")?.cells ?? {} };
  };
  const rows = () => store.listForStudent(S);
  const stored = async () => (await rows()).flatMap((r) => (r.lost ? [r.lost.text] : Object.values(r.changes.cells.r1 ?? {})));
  return { server, store, alive, open, rows, stored, setDelay: (f: () => number) => (delay = f) };
}

describe("이슈 237 재현: 한 탭이 다른 탭의 보관 글을 지우거나 덮어쓰지 않는다", () => {
  it("A가 끊긴 채 쓴 글은 B가 다른 칸을 써도 남는다(덮어쓰기)", async () => {
    const w = world();
    const a = w.open();
    const b = w.open();
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    await b.write("y", "B의 글");
    await b.flush();
    expect((await w.stored()).sort()).toEqual(["A의 글", "B의 글"]);
  });

  it("B가 저장에 성공해도 A의 글은 남고, B는 「저장됨」이라고 하지 않는다(지우기)", async () => {
    const w = world();
    const a = w.open();
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    w.server.net = true;
    const b = w.open();
    await b.write("y", "B의 글");
    await b.flush();
    expect(await w.stored()).toEqual(["A의 글"]);
    expect(b.saver.getSnapshot()).toMatchObject({ state: "elsewhere", message: MESSAGES.elsewhere });
  });

  it("A가 닫히면 B가 이어받아 올리고, 그 뒤에 「저장됨」이 된다", async () => {
    const w = world();
    const a = w.open();
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    w.server.net = true;
    const b = w.open();
    await b.flush();
    expect(b.saver.getSnapshot().state).toBe("elsewhere");
    await a.close();
    await b.flush();
    expect(w.server.cells.x).toBe("A의 글");
    expect(b.saver.getSnapshot().state).toBe("saved");
    expect(await w.rows()).toEqual([]);
  });

  it("다른 학생 세션이 되어 멈춘 탭은 잠금을 놓아, 다시 들어온 탭이 그 글을 올린다", async () => {
    const w = world();
    const a = w.open();
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    a.saver.stopForSessionChange();
    await a.saver.settled();
    w.server.net = true;
    const again = w.open();
    await again.flush();
    expect(w.server.cells.x).toBe("A의 글");
    expect(await w.rows()).toEqual([]);
  });

  it("옛 형식(저장기 id 없는) 행도 이어받아 올린다", async () => {
    const w = world();
    await w.store.put({ studentId: S, courseId: C, templateId: T, changes: setCell(emptyChanges(), "r1", "x", "옛 글"), updatedAt: 1 });
    const a = w.open();
    await a.flush();
    expect(w.server.cells.x).toBe("옛 글");
    expect(await w.rows()).toEqual([]);
  });

  it("행을 빼앗긴 주인은 아직 확인받지 못한 글을 다시 둔다", async () => {
    const w = world();
    const a = w.open({ locks: false });
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    await w.store.transact(S, T, (rows) => ({ remove: rows.map((r) => r.key) }));
    await a.flush();
    expect(await w.stored()).toEqual(["A의 글"]);
  });

  it("읽고 옮기는 사이에 주인이 쓴 글은 사라지지 않는다(한 트랜잭션)", async () => {
    const w = world();
    const owner = { studentId: S, courseId: C, templateId: T, writer: "owner", updatedAt: 1 };
    await w.store.put({ ...owner, changes: setCell(emptyChanges(), "r1", "x", "처음") });
    w.server.net = false;
    let wrote = false;
    // 첫 트랜잭션이 끝나자마자 주인이 더 쓴다
    const spy: PendingStore = {
      ...w.store,
      transact: async (s, t, change) => {
        await w.store.transact(s, t, change);
        if (wrote) return;
        wrote = true;
        await w.store.put({ ...owner, changes: setCell(emptyChanges(), "r1", "x", "처음에 더") });
      },
    };
    const b = w.open({ store: spy });
    await b.flush();
    expect(await w.stored()).toContain("처음에 더");
  });
});

describe("이어받을 때 묻기", () => {
  /** A가 x를 끊긴 채 고치고 닫은 뒤, 그사이 서버를 바꾼다. */
  async function orphan(change: (w: ReturnType<typeof world>) => void) {
    const w = world();
    w.server.cells.x = "처음";
    const a = w.open();
    w.server.net = false;
    await a.write("x", "A의 글");
    await a.flush();
    await a.close();
    w.server.net = true;
    change(w);
    const b = w.open();
    await b.flush();
    return { w, b };
  }

  it("버전이 달라도 그 칸을 아무도 바꾸지 않았으면 묻지 않고 올린다", async () => {
    const { w, b } = await orphan((w) => {
      w.server.cells.y = "다른 칸";
      w.server.version++;
    });
    expect(b.saver.getSnapshot()).toMatchObject({ state: "saved", choice: false });
    expect(w.server.cells.x).toBe("A의 글");
  });

  it("서버 값이 원래 값과도 내 값과도 다르면 올리지 않고 묻고, 버리기·올리기를 따른다", async () => {
    for (const pick of ["applyMine", "discardMine"] as const) {
      const { w, b } = await orphan((w) => {
        w.server.cells.x = "다른 기기의 글";
        w.server.version++;
      });
      expect(b.saver.getSnapshot()).toMatchObject({ choice: true, state: "conflict", message: MESSAGES.choiceDraft });
      expect(b.screen().x).toBe("A의 글");
      expect(w.server.cells.x).toBe("다른 기기의 글");
      await b.saver[pick]();
      await b.saver.settled();
      expect(w.server.cells.x).toBe(pick === "applyMine" ? "A의 글" : "다른 기기의 글");
      expect(await w.rows()).toEqual([]);
    }
  });

  it("원래 값이 없는 옛 행은 버전으로 판단한다", async () => {
    for (const [baseVersion, asks] of [[1, false], [0, true]] as const) {
      const w = world();
      w.server.cells.x = "서버";
      await w.store.put({ studentId: S, courseId: C, templateId: T, changes: setCell(emptyChanges(), "r1", "x", "옛 행"), baseVersion, updatedAt: 1 });
      const a = w.open();
      await a.flush();
      expect(a.saver.getSnapshot().choice).toBe(asks);
    }
  });

  it("마감에 거부된 행은 마감 전이고 버전이 다르면 묻는다(ADR 0027 6절)", async () => {
    const w = world();
    const a = w.open();
    w.server.closed = "deadline";
    await a.write("x", "마감 글");
    await a.flush();
    await a.close();
    w.server.closed = null;
    w.server.version++;
    const b = w.open();
    await b.flush();
    expect(b.saver.getSnapshot()).toMatchObject({ choice: true, state: "closed" });
    expect(await w.stored()).toEqual(["마감 글"]);
  });

  it("제출된 기록을 열면 끝난 탭의 행은 버리고 알리며, 살아 있는 탭의 행은 그대로 둔다", async () => {
    const w = world();
    const dead = w.open();
    const live = w.open();
    w.server.net = false;
    await dead.write("x", "끝난 탭");
    await live.write("y", "산 탭");
    await dead.close();
    w.server.net = true;
    w.server.status = "submitted";
    const b = w.open();
    await b.flush();
    expect(b.saver.discarded).toBe(1);
    expect(b.saver.getSnapshot().notice).toContain("1개를 버렸습니다");
    expect(await w.stored()).toEqual(["산 탭"]);
  });

  it("IndexedDB에서도 두 저장기의 이어받기가 겹쳐 글을 잃지 않는다", async () => {
    const w = world(createIndexedDbStore(new IDBFactory()));
    await w.store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "남은 글"), updatedAt: 1 });
    w.server.net = false;
    const a = w.open();
    const b = w.open();
    await Promise.all([a.flush(), b.flush()]);
    expect(await w.stored()).toEqual(["남은 글"]);
  });
});

describe("마감에 거부된 글이 서버 내용과 같을 때(이슈 224)", () => {
  async function same(closed: "deadline" | null) {
    const w = world();
    const a = w.open();
    w.server.closed = "deadline";
    await a.write("x", "내 글");
    await a.flush();
    w.server.cells.x = "내 글"; // 다른 기기가 같은 글을 올렸다
    w.server.version++;
    w.server.closed = closed;
    await a.flush();
    return { w, a };
  }

  it("마감이 지났으면 closed인 채 보관한다", async () => {
    const { w, a } = await same("deadline");
    expect(a.saver.getSnapshot()).toMatchObject({ state: "closed", choice: false, unsaved: true });
    expect(await w.stored()).toEqual(["내 글"]);
  });

  it("마감 전이면 묻지 않고 지운다", async () => {
    const { w, a } = await same(null);
    expect(a.saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
    expect(await w.rows()).toEqual([]);
  });
});

describe("마감에 거부된 글을 보내다 409가 난 경우(이슈 224)", () => {
  it("서버에 같은 글이 있으면 묻지 않고 지운다", async () => {
    const store = createMemoryStore();
    const rows = (x: string) => [{ id: "r1", cells: { x } }];
    const results: SendResult[] = [{ kind: "deadline", message: MESSAGES.deadline }, { kind: "conflict", current: { id: "e1", version: 2, status: "draft", rows: rows("내 글") } }];
    const patch = async () => results.shift()!;
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: patch, patch }, store, debounceMs: NEVER, checkDeadline: async () => ({ kind: "found", entry: { id: "e1", version: 1, status: "draft", rows: [] }, duePassed: false }) });
    saver.edit((p) => setCell(p, "r1", "x", "내 글"));
    await saver.flush();
    await saver.retry();
    await saver.settled();
    expect(results).toEqual([]);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
    expect(await store.listForStudent(S)).toEqual([]);
  });
});

describe("저장기 잠금", () => {
  it("잠금을 잡기 전에는 행을 쓰지 않는다", async () => {
    const store = createMemoryStore();
    let granted = () => {};
    const saver = new Autosaver({
      studentId: S,
      courseId: C,
      templateId: T,
      writer: "w",
      ready: new Promise<void>((resolve) => (granted = resolve)),
      confirmed: { id: "e1", version: 1, status: "draft", rows: [] },
      transport: {} as SaveTransport,
      store,
      debounceMs: NEVER,
    });
    saver.edit((p) => setCell(p, "r1", "x", "글"));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(await store.listForStudent(S)).toEqual([]);
    granted();
    await saver.settled();
    expect(await store.listForStudent(S)).toHaveLength(1);
    saver.dispose();
  });

  it("빌린 저장기마다 잠금을 잡고, 돌려줘 정리되면 놓는다", async () => {
    const release = vi.fn();
    const hold = vi.fn(() => ({ held: Promise.resolve(), release }));
    const sync = new PendingSync({ store: createMemoryStore(), transportFor: () => ({}) as SaveTransport, fetchEntries: vi.fn(), locks: { hold, alive: async () => new Set() } });
    let writer: string | undefined;
    const held = sync.acquire(S, T, (owner) => {
      writer = owner.writer;
      return new Autosaver({ ...owner, studentId: S, courseId: C, templateId: T, confirmed: { id: null, version: 0, status: "empty", rows: [] }, transport: {} as SaveTransport, store: null });
    });
    expect(hold).toHaveBeenCalledWith(writer);
    expect(release).not.toHaveBeenCalled();
    held.release();
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
  });

  it("Web Locks로 살아 있는 저장기를 알고, 없으면 null이다", async () => {
    const held = new Set<string>();
    const manager = {
      request: async (name: string, run: () => Promise<void>) => {
        held.add(name);
        await run();
        held.delete(name);
      },
      query: async () => ({ held: [...held, "남의 잠금"].map((name) => ({ name })) }),
    } as unknown as LockManager;
    const locks = browserWriterLocks(manager)!;
    const lock = locks.hold("w1");
    await lock.held;
    expect(await locks.alive()).toEqual(new Set(["w1"]));
    lock.release();
    await vi.waitFor(async () => expect(await locks.alive()).toEqual(new Set()));
    expect(browserWriterLocks(null)).toBeNull();
  });

  it("살아 있는 탭의 글이 있으면 서버에 묻지 않고 기기 안에서만 다시 보고, 그 탭이 끝나면 이어받는다", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      await store.put({ studentId: S, courseId: C, templateId: T, writer: "a", changes: setCell(emptyChanges(), "r1", "x", "A의 글"), updatedAt: 1 });
      const alive = new Set(["a"]);
      const patch = vi.fn(async (): Promise<SendResult> => ({ kind: "ok", entry: { id: "e1", version: 2, status: "draft", rows: [] } }));
      const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "b", alive: async () => new Set(alive), recheckMs: 5_000, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: patch, patch }, store });
      await saver.flush();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(saver.getSnapshot().state).toBe("elsewhere");
      expect(patch).not.toHaveBeenCalled();
      alive.clear();
      await vi.advanceTimersByTimeAsync(5_000);
      await saver.settled();
      expect(patch).toHaveBeenCalledTimes(1);
      expect(saver.getSnapshot().state).toBe("saved");
      saver.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- 임의 순서 ----

function random(seed: number) {
  let x = seed * 2654435761;
  return (n: number) => {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    return x % n;
  };
}

/**
 * 두 탭이 쓰기·전송·거부·끊김·닫기·다시 열기를 임의 순서로 한다. 탭이 칸에 마지막으로 쓴 글은
 * (열이 없어지고 떼어 낸 글을 닫는 것도 섞는다) 언제나 서버(지난 저장 포함)·보관소·살아 있는 화면 가운데 하나에 있거나, 학생이 화면에서 보고 고쳐 썼거나 「버리기」한 것이어야 한다.
 */
async function sequence(seed: number, locks: boolean): Promise<string[]> {
  const pick = random(seed + 1);
  const w = world();
  w.setDelay(() => pick(6));
  const tabs = [w.open({ locks }), w.open({ locks })];
  const last = new Map<string, string>(); // `${writer}/${칸}` → 글
  const discarded = new Set<unknown>();
  const log: string[] = [];
  let texts = 0;

  const lost = async () => {
    const there = new Set<unknown>([...w.server.history, ...(await w.stored()), ...discarded]);
    for (const tab of tabs) for (const v of [...Object.values(tab.screen()), ...tab.saver.getSnapshot().dropped.map((d) => d.text)]) there.add(v);
    return [...last.values()].filter((v) => !there.has(v));
  };

  for (let step = 0; step < 40; step++) {
    const i = pick(2);
    const tab = tabs[i];
    const action = pick(14);
    log.push(`${step}:${tab.writer}:${action}`);
    if (action <= 2) {
      const key = ["x", "y"][pick(2)];
      const value = `글${++texts}`;
      const seen = tab.screen()[key];
      if (tab.saver.edit((p: PendingChanges) => setCell(p, "r1", key, value))) {
        last.set(`${tab.writer}/${key}`, value);
        discarded.add(seen);
      }
    } else if (action <= 4) void tab.saver.retry();
    else if (action === 5) w.server.net = !w.server.net;
    else if (action === 6) w.server.closed = w.server.closed ? null : pick(2) ? "closed" : "deadline";
    else if (action === 7) {
      await tab.close();
      tabs[i] = w.open({ locks });
      void tabs[i].saver.retry();
    } else if (action === 8 && tab.saver.getSnapshot().choice) {
      if (pick(2)) await tab.saver.applyMine();
      else {
        for (const v of Object.values(tab.screen())) discarded.add(v);
        await tab.saver.discardMine();
      }
    } else if (action === 9) await tab.saver.settled();
    else if (action === 12 && w.server.gone.size === 0 && pick(3) === 0) {
      w.server.gone.add(["x", "y"][pick(2)]);
      w.server.version++;
    } else if (action === 13) {
      for (const d of tab.saver.getSnapshot().dropped) discarded.add(d.text);
      tab.saver.closeDropped();
    }
    for (let n = pick(8); n > 0; n--) await Promise.resolve();
    if (action === 7 || action === 9) {
      const gone = await lost();
      if (gone.length > 0) return [...gone, ...log];
    }
  }
  for (const tab of tabs) await tab.saver.settled();
  return (await lost()).length > 0 ? [...(await lost()), ...log] : [];
}

describe("임의 순서: 학생이 쓴 글이 서버·보관소·화면 어디에도 없게 되는 일이 없다", () => {
  it.each([
    ["Web Locks 있음", true],
    ["Web Locks 없음", false],
  ])("%s", async (_name, locks) => {
    for (let seed = 0; seed < 1500; seed++) expect(await sequence(seed, locks), `seed ${seed}`).toEqual([]);
  }, 120_000);
});
