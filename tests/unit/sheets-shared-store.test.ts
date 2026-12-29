// 여러 탭이 한 기기 보관소를 쓰는 일(이슈 237, ADR 0022): 어떤 탭도 자기가 읽거나 쓰지 않은 글을 지우거나 덮어쓰지 않는다.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { Autosaver, MESSAGES, type Confirmed, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { addRow, addSent, emptyChanges, MAX_SENT, removeRow, setCell, type ChangeBody, type PendingChanges } from "@/modules/sheets/client/changes";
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
    w.server.closed = "closed"; // 읽을 수는 있고 쓰기만 안 된다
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

describe("이어받기 전에 서버의 지금 상태를 읽는다(이슈 237 리뷰)", () => {
  it("예전에 잠긴 채 열려 있던 탭은 재작성 허용 뒤의 글을 버리지 않고 풀린다", async () => {
    const w = world();
    w.server.status = "submitted";
    const c = w.open();
    w.server.status = "draft";
    w.server.version++;
    const b = w.open();
    w.server.net = false;
    await b.write("x", "재작성 글");
    await b.close();
    w.server.net = true;
    await c.flush();
    expect(c.saver.discarded).toBe(0);
    expect(w.server.cells.x).toBe("재작성 글");
    expect(c.saver.getSnapshot()).toMatchObject({ state: "saved", readOnly: false });
  });

  it("낡은 서버 값과 같다고 되돌린 글의 행을 지우지 않는다", async () => {
    const w = world();
    w.server.cells.x = "첫 안";
    const b = w.open();
    const a = w.open();
    await a.write("x", "둘째 안");
    await a.flush();
    w.server.net = false;
    await a.write("x", "첫 안");
    await a.close();
    w.server.net = true;
    await b.flush();
    expect(w.server.cells.x).toBe("첫 안");
    expect(b.screen().x).toBe("첫 안");
    expect(b.saver.getSnapshot()).toMatchObject({ state: "saved", choice: false });
  });

  it("서버를 읽지 못하면 행을 그대로 두고 「저장됨」이라고 하지 않는다", async () => {
    const w = world();
    await w.store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "남은 글"), updatedAt: 1 });
    w.server.net = false;
    const b = w.open();
    await b.flush();
    expect(b.saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.unchecked });
    expect(await w.stored()).toEqual(["남은 글"]);
  });

  it("「버리기」를 고르면 화면은 서버의 지금 글이다", async () => {
    const w = world();
    const b = w.open(); // 빈 화면으로 열려 있다
    w.server.cells.x = "서버 글";
    w.server.version++;
    await w.store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "남은 글"), base: { r1: { x: null } }, baseVersion: 1, updatedAt: 1 });
    await b.flush();
    expect(b.saver.getSnapshot().choice).toBe(true);
    await b.saver.discardMine();
    expect(b.screen().x).toBe("서버 글");
    expect(b.saver.getSnapshot().state).toBe("saved");
  });

  it("끊긴 채 지운 행에 다른 탭이 저장한 글은 묻지 않고 지우지 않는다", async () => {
    const w = world();
    w.server.cells.x = "처음";
    const a = w.open();
    const b = w.open();
    w.server.net = false;
    a.saver.edit((p) => removeRow(p, "r1"));
    await a.saver.settled();
    w.server.net = true;
    await b.write("x", "나중 글");
    await b.flush();
    await a.flush();
    expect(a.saver.getSnapshot()).toMatchObject({ choice: true, message: MESSAGES.choiceDraft });
    expect(w.server.cells.x).toBe("나중 글");
  });

  it("내가 저장한 뒤 다른 칸이 바뀌어 409가 나도 묻지 않는다", async () => {
    const w = world();
    const a = w.open();
    a.saver.edit((p) => setCell(p, "r1", "x", "1"));
    const sending = a.saver.flush();
    for (let i = 0; i < 3; i++) await Promise.resolve();
    a.saver.edit((p) => setCell(p, "r1", "x", "2")); // 보내는 중에 더 썼다
    await sending;
    await a.saver.settled();
    expect(w.server.cells.x).toBe("1");
    w.server.cells.y = "다른 칸";
    w.server.version++;
    await a.flush();
    expect(a.saver.getSnapshot()).toMatchObject({ choice: false, state: "saved" });
    expect(w.server.cells.x).toBe("2");
  });

  it("묻는 중에 행을 빼앗겨도 retry가 다시 둔다", async () => {
    const w = world();
    const a = w.open({ locks: false });
    w.server.net = false;
    await a.write("x", "A의 글");
    w.server.net = true;
    w.server.cells.x = "다른 글";
    w.server.version++;
    await a.flush();
    expect(a.saver.getSnapshot().choice).toBe(true);
    await w.store.transact(S, T, (rows) => ({ remove: rows.map((r) => r.key) }));
    await a.flush();
    expect(await w.stored()).toEqual(["A의 글"]);
  });
});

describe("보냈지만 답을 모르는 값은 보관 행이 칸마다 갖는다(이슈 237 재리뷰)", () => {
  /** 답을 골라 잃을 수 있는 서버 하나와 탭 하나. r1 한 행만 쓴다. */
  function single(options: { store?: PendingStore; cells?: Record<string, unknown> } = {}) {
    const server = { version: 1, cells: { ...options.cells } as Record<string, unknown>, removed: false, mode: "ok" as "ok" | "lose" | "down" | "refuse", meanwhile: undefined as (() => void) | undefined };
    const store = options.store ?? createMemoryStore();
    const view = (value: unknown) => (typeof value === "object" && value !== null ? { ...value, state: "open", summary: "요약" } : value);
    const entry = (): Confirmed => ({ id: "e1", version: server.version, status: "draft", rows: server.removed ? [] : [{ id: "r1", cells: Object.fromEntries(Object.entries(server.cells).map(([k, v]) => [k, view(v)])) }] });
    const patch = async (_id: string, version: number, body: ChangeBody): Promise<SendResult> => {
      if (server.mode === "down") return { kind: "offline", message: "끊김" };
      if (server.mode === "refuse") return { kind: "closed", message: "닫힘" };
      if (version !== server.version) return { kind: "conflict", current: entry() };
      for (const { key, value } of body.cells) server.cells[key] = value;
      if (body.rows?.remove) server.removed = true;
      server.version++;
      const meanwhile = server.meanwhile;
      server.meanwhile = undefined;
      const answer: SendResult = server.mode === "lose" ? { kind: "offline", message: "답을 못 받음" } : { kind: "ok", entry: entry() };
      meanwhile?.();
      return answer;
    };
    let writers = 0;
    const open = () => new Autosaver({ studentId: S, courseId: C, templateId: T, writer: `s${++writers}`, confirmed: entry(), transport: { createFirst: (_t, body) => patch("e1", server.version, body), patch }, store, checkDeadline: async () => ({ kind: "found", entry: entry(), duePassed: false }), debounceMs: NEVER, offlineRetryMs: NEVER, recheckMs: NEVER });
    const send = async (saver: Autosaver, change: (p: PendingChanges) => PendingChanges) => {
      saver.edit(change);
      await saver.flush();
      await saver.settled();
    };
    return { server, store, open, send, entry };
  }
  const put = (key: string, value: unknown) => (p: PendingChanges) => setCell(p, "r1", key, value);
  const fine = { choice: false, state: "saved", unsaved: false };

  it("답을 잃고 더 쓴 뒤 또 끊겨도 묻지 않는다", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "lose";
    await w.send(a, put("x", "1"));
    w.server.mode = "down";
    await w.send(a, put("x", "12"));
    w.server.mode = "ok";
    await a.retry();
    expect(a.getSnapshot()).toMatchObject(fine);
    expect(w.server.cells.x).toBe("12");
  });

  it("답을 잃고 더 쓴 뒤 새로 고쳐도 묻지 않고, 확인되면 행과 함께 비운다", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "lose";
    await w.send(a, put("x", "1"));
    w.server.mode = "down";
    await w.send(a, put("x", "12"));
    expect((await w.store.listForStudent(S))[0].sent).toEqual({ r1: { x: ["1", "12"] } });
    a.dispose();
    w.server.mode = "ok";
    const again = w.open();
    await again.flush();
    await again.settled();
    expect(again.getSnapshot()).toMatchObject(fine);
    expect(w.server.cells.x).toBe("12");
    expect(await w.store.listForStudent(S)).toEqual([]);
  });

  it("저장이 확인되면 앞서 답을 모르던 값을 비운다(그사이 쓴 글이 남아 있어도)", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "down";
    await w.send(a, put("x", "1"));
    w.server.mode = "ok";
    w.server.meanwhile = () => {
      a.edit(put("y", "9"));
      w.server.mode = "down"; // 이어서 보내는 것은 끊긴다
    };
    await a.retry();
    await a.settled();
    await a.flush(); // 이어서 보낸다
    await a.settled();
    expect((await w.store.listForStudent(S))[0].sent).toEqual({ r1: { y: ["9"] } });
  });

  it("서버가 받지 않았다고 답한 값은 답을 모르는 값에 넣지 않는다", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "down";
    await w.send(a, put("x", "1"));
    w.server.mode = "refuse";
    await w.send(a, put("x", "2"));
    expect((await w.store.listForStudent(S))[0].sent).toEqual({ r1: { x: ["1"] } });
  });

  it("답을 잃고 그 행을 지운 뒤 또 끊겨도 묻지 않는다", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "lose";
    await w.send(a, put("x", "1"));
    w.server.mode = "down";
    await w.send(a, (p) => removeRow(p, "r1"));
    w.server.mode = "ok";
    await a.retry();
    expect(a.getSnapshot()).toMatchObject(fine);
    expect(w.server.removed).toBe(true);
  });

  it("답을 잃은 추가 행을 지우면 삭제를 보낸다(지운 행이 되살아나 다시 묻지 않는다)", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "lose";
    await w.send(a, (p) => setCell(addRow(p, "n1"), "n1", "x", "1"));
    w.server.mode = "down";
    await a.retry();
    await w.send(a, (p) => removeRow(p, "n1"));
    expect((await w.store.listForStudent(S))[0].changes.removeRows).toEqual(["n1"]);
  });

  it("문항 칸은 id로 비교한다: 서버가 덧붙인 값이 있어도 묻지 않는다", async () => {
    const w = single();
    const a = w.open();
    w.server.mode = "lose";
    await w.send(a, put("q", { id: "p1" }));
    w.server.mode = "ok";
    await w.send(a, put("q", { id: "p2" }));
    expect(a.getSnapshot()).toMatchObject(fine);
    expect(w.server.cells.q).toEqual({ id: "p2" });
  });

  it("서버가 받지 않았다고 분명히 답한 값은 기억하지 않는다", async () => {
    const w = single();
    const a = w.open();
    w.server.version++; // 409
    w.server.cells.y = "다른 칸";
    await w.send(a, put("x", "1"));
    w.server.mode = "down";
    await w.send(a, put("x", "2"));
    expect((await w.store.listForStudent(S))[0].sent).toEqual({ r1: { x: ["2"] } });
  });

  it("끝난 저장의 값을 기억해 두었다가 이어받은 다른 행을 판정하지 않는다(답만 잃음 → 제출 → 재작성 허용)", async () => {
    const w = single();
    const b = w.open();
    w.server.mode = "lose";
    await w.send(b, put("x", "B의 글"));
    b.setConfirmed({ ...w.entry(), status: "submitted" });
    await b.settled();
    w.server.mode = "ok";
    w.server.version++; // 재작성 허용
    await w.store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "A의 이른 글"), base: { r1: { x: null } }, baseVersion: 1, updatedAt: 1 });
    await b.flush();
    expect(b.getSnapshot()).toMatchObject({ choice: true, message: MESSAGES.choiceDraft });
    expect(w.server.cells.x).toBe("B의 글");
  });

  it("행의 값은 그 행의 판정에만 쓰고 이어받을 때 함께 옮겨 간다", async () => {
    const w = single({ cells: { x: "보냈던 글" } });
    await w.store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "더 쓴 글"), base: { r1: { x: null } }, sent: { r1: { x: ["보냈던 글"] } }, baseVersion: 0, updatedAt: 1 });
    w.server.mode = "down";
    const a = w.open();
    await a.flush();
    await a.settled();
    expect(a.getSnapshot().choice).toBe(false);
    expect((await w.store.listForStudent(S))[0].sent).toEqual({ r1: { x: ["보냈던 글", "더 쓴 글"] } });
  });

  it("보낸 값은 겹치지 않게 상한까지만 기억하고, 넘으면 첫 값은 남기고 가운데를 잊는다", () => {
    let sent = {};
    for (let n = 0; n <= MAX_SENT; n++) sent = addSent(addSent(sent, setCell(emptyChanges(), "r1", "x", `${n}`)), setCell(emptyChanges(), "r1", "x", `${n}`));
    expect(sent).toEqual({ r1: { x: ["0", ...Array.from({ length: MAX_SENT - 1 }, (_, n) => `${n + 2}`)] } });
  });

  it("첫 값으로 되돌려 써서 다시 보내도 첫 값은 첫 자리에 남는다", () => {
    let sent = {};
    for (const value of ["0", "1", "0"]) sent = addSent(sent, setCell(emptyChanges(), "r1", "x", value));
    expect(sent).toEqual({ r1: { x: ["0", "1"] } });
    for (let n = 2; n <= MAX_SENT; n++) sent = addSent(sent, setCell(emptyChanges(), "r1", "x", `${n}`));
    expect(sent).toEqual({ r1: { x: ["0", ...Array.from({ length: MAX_SENT - 1 }, (_, n) => `${n + 2}`)] } });
  });

  it("서버를 읽는 동안 쓴 글은 다시 예약해 보낸다(「저장 중…」에 머물지 않는다)", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemoryStore();
      let version = 1;
      const patch = vi.fn(async (): Promise<SendResult> => ({ kind: "ok", entry: { id: "e1", version: ++version, status: "draft", rows: [] } }));
      let answer = () => {};
      const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "me", alive: async () => new Set(), confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: patch, patch }, store, checkDeadline: () => new Promise((resolve) => (answer = () => resolve({ kind: "found", entry: { id: "e1", version, status: "draft", rows: [] }, duePassed: false }))) });
      await store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "y", "남은 글"), updatedAt: 1 });
      saver.edit(put("x", "첫"));
      void saver.flush();
      await vi.advanceTimersByTimeAsync(0); // 보내고 나서 남은 행을 보려고 서버를 읽는 중
      saver.edit(put("x", "읽는 동안"));
      await vi.advanceTimersByTimeAsync(2_000); // 읽는 것이 늦어 저장 시각이 먼저 왔다
      answer();
      await vi.advanceTimersByTimeAsync(2_000);
      answer();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(patch.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(saver.getSnapshot().state).not.toBe("saving");
      saver.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("늦게 온 낮은 버전의 서버 읽기는 무시한다(낡은 draft로 잠금이 풀리지 않는다)", async () => {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "x", "남은 글"), updatedAt: 1 });
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, confirmed: { id: "e1", version: 3, status: "submitted", rows: [] }, transport: {} as SaveTransport, store, checkDeadline: async () => ({ kind: "found", entry: { id: "e1", version: 2, status: "draft", rows: [] }, duePassed: false }) });
    await saver.flush();
    expect(saver.getSnapshot().state).toBe("locked");
    expect(await store.listForStudent(S)).toHaveLength(1);
  });

  it("서버를 읽는 동안 바뀐 행은 이번에는 다루지 않는다", async () => {
    const store = createMemoryStore();
    const row = { studentId: S, courseId: C, templateId: T, writer: "owner", updatedAt: 1 };
    await store.put({ ...row, changes: setCell(emptyChanges(), "r1", "x", "읽기 전") });
    const patch = vi.fn(async (): Promise<SendResult> => ({ kind: "offline", message: "끊김" }));
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "me", recheckMs: NEVER, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: patch, patch }, store, checkDeadline: async () => {
      await store.put({ ...row, changes: setCell(emptyChanges(), "r1", "x", "읽는 동안") });
      return { kind: "found", entry: { id: "e1", version: 1, status: "draft", rows: [] }, duePassed: false };
    } });
    await saver.flush();
    expect(patch).not.toHaveBeenCalled();
    expect(saver.getSnapshot().state).toBe("elsewhere");
    expect(await store.listForStudent(S)).toMatchObject([{ writer: "owner" }]);
    saver.dispose();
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

  it("마지막 쓰기가 끝나기 전에는 잠금을 놓지 않는다", async () => {
    const release = vi.fn();
    const inner = createMemoryStore();
    let written = () => {};
    const gate = new Promise<void>((resolve) => (written = resolve));
    const store: PendingStore = { ...inner, put: (r) => gate.then(() => inner.put(r)) };
    const sync = new PendingSync({ store, transportFor: () => ({}) as SaveTransport, fetchEntries: vi.fn(), locks: { hold: () => ({ held: Promise.resolve(), release }), alive: async () => new Set() } });
    const offline = async (): Promise<SendResult> => ({ kind: "offline", message: "끊김" });
    const held = sync.acquire(S, T, (owner) => new Autosaver({ ...owner, studentId: S, courseId: C, templateId: T, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: offline, patch: offline }, store, offlineRetryMs: NEVER }));
    held.saver.edit((p) => setCell(p, "r1", "x", "글"));
    held.saver.stopForSessionChange(); // 이때는 저장을 기다리지 않고 돌려받는다
    held.release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    written();
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
  });

  it("잠금을 시간 안에 얻지 못해도 보관은 하고, 살아 있는지 알 수 없으면 거부한다", async () => {
    const never = () => new Promise<never>(() => {});
    const locks = browserWriterLocks({ request: never, query: never } as unknown as LockManager, 10)!;
    await locks.hold("w1").held;
    await expect(locks.alive()).rejects.toThrow();
  });

  it("살아 있는지 알 수 없으면 남의 행을 건드리지 않는다", async () => {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, writer: "a", changes: setCell(emptyChanges(), "r1", "x", "A의 글"), updatedAt: 1 });
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "b", alive: async () => Promise.reject(new Error("timeout")), recheckMs: NEVER, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: {} as SaveTransport, store });
    await saver.flush();
    expect(saver.getSnapshot().state).toBe("elsewhere");
    expect(await store.listForStudent(S)).toHaveLength(1);
    saver.dispose();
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
      const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "b", alive: async () => new Set(alive), recheckMs: 5_000, checkDeadline: async () => ({ kind: "found", entry: { id: "e1", version: 1, status: "draft", rows: [] }, duePassed: false }), confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: patch, patch }, store });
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

type Cells = Record<string, Record<string, unknown>>;
type Sent = Record<string, Record<string, unknown[]>>;
/** 답을 못 받은 값들을 칸 모양으로 */
const history = (sent: Sent): Cells[] => Array.from({ length: 10 }, (_, n) => Object.fromEntries(Object.entries(sent).map(([id, row]) => [id, Object.fromEntries(Object.entries(row).map(([key, values]) => [key, values[n]]))])));
const texts = (cells: Cells) => Object.values(cells).flatMap((row) => Object.values(row));

/**
 * 세 탭이 쓰기·행 추가·삭제·전송·거부·끊김·마감·제출·재작성 허용·닫기·갑자기 닫기·열이 없어짐·떼어 낸 글 닫기를 임의 순서로 한다.
 * 학생이 쓴 글은 언제나 서버의 지금 값·보관소·살아 있는 탭의 아직 보내지 않은 글 가운데 하나에 있어야 한다.
 * 없어져도 되는 것은 학생이 그 글을 본 상태에서 고치거나 지웠을 때, 「올리기」로 덮거나 「버리기」한 때, 제출로 올라가지 않게 된 때뿐이다.
 */
async function sequence(seed: number, locks: boolean, single = false): Promise<string[]> {
  const pick = random(seed + 1);
  const server = { version: 1, rows: { r1: {}, r2: {} } as Cells, status: "draft" as Confirmed["status"], net: true, lose: false, closed: null as null | "closed" | "deadline", gone: new Set<string>(), cols: new Set(["x", "y"]) };
  const store = createMemoryStore();
  const alive = new Set<string>();
  const allowed = new Set<unknown>();
  const written = new Set<string>();
  const past: Record<string, string[]> = {}; // 칸마다 누가 쓴 적 있는 글
  const log: string[] = [];
  let count = 0;
  let writers = 0;
  let clock = 0;
  const tick = async (n: number) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  // 없어진 열의 값은 서버에 남지만 학생 화면에는 보내지 않는다
  const entry = (): Confirmed => ({ id: "e1", version: server.version, status: server.status, rows: Object.entries(server.rows).map(([id, cells]) => ({ id, cells: Object.fromEntries(Object.entries(cells).filter(([key]) => !server.gone.has(key))) })) });
  const checkColumns = (changes: PendingChanges) => {
    const kept = { ...emptyChanges(), addRows: changes.addRows, removeRows: changes.removeRows };
    const dropped = [];
    for (const [rowId, row] of Object.entries(changes.cells))
      for (const [key, value] of Object.entries(row)) {
        if (server.gone.has(key)) dropped.push({ rowId, key, label: key, text: String(value), reason: "열이 없어졌습니다." });
        else kept.cells[rowId] = { ...kept.cells[rowId], [key]: value };
      }
    return { changes: kept, dropped };
  };

  const open = () => {
    const writer = `w${++writers}`;
    // 이 탭이 아는 열. 열이 더해져도 양식을 다시 읽기 전에는 모른다(낡은 양식)
    const known = new Set(server.cols);
    let dead = false;
    // 멈춘 탭은 깨어날 때까지 요청도 보관소 접근도 나아가지 않는다
    let frozen: Promise<void> | null = null;
    let thaw = () => {};
    const awake = async () => {
      while (frozen) await frozen;
    };
    if (locks) alive.add(writer);
    const gone = () => new Promise<never>(() => {});
    const patch = async (_id: string, version: number, body: ChangeBody): Promise<SendResult> => {
      await tick(pick(6));
      await awake();
      if (dead && pick(2)) return gone(); // 닫힌 탭의 요청은 닿지 않았을 수 있다
      if (!server.net) return { kind: "offline", message: "끊김" };
      if (server.closed === "closed") return { kind: "closed", message: "닫힘" };
      if (server.closed === "deadline") return { kind: "deadline", message: MESSAGES.deadline };
      if (server.status !== "draft") return { kind: "locked", message: "제출" };
      if (version !== server.version) return { kind: "conflict", current: entry() };
      if (body.cells.some((c) => server.gone.has(c.key))) return { kind: "invalid_cells", message: "열이 없습니다." };
      for (const { id } of body.rows?.add ?? []) server.rows[id] ??= {};
      for (const { rowId, key, value } of body.cells) (server.rows[rowId] ??= {})[key] = value;
      for (const id of body.rows?.remove ?? []) {
        // 행을 지우면 학생에게 안 보이는 없어진 열의 값도 함께 지워진다
        for (const [key, value] of Object.entries(server.rows[id] ?? {})) if (server.gone.has(key)) allowed.add(value);
        delete server.rows[id];
      }
      server.version++;
      // 저장은 됐는데 답만 잃는다
      if (server.lose && !dead && pick(3) === 0) return { kind: "offline", message: "답을 못 받음" };
      return { kind: "ok", entry: entry() };
    };
    // 닫힌 탭은 보관소를 더 건드리지 않는다
    const own: PendingStore = {
      ...store,
      put: async (r) => (await awake(), dead ? undefined : store.put(r)),
      remove: async (...args) => (await awake(), dead ? undefined : store.remove(...args)),
      transact: async (s, t, change) => (await awake(), dead ? undefined : store.transact(s, t, change)),
    };
    const saver = new Autosaver({
      studentId: S,
      courseId: C,
      templateId: T,
      writer,
      confirmed: entry(),
      transport: { createFirst: (_t, body) => patch("e1", server.version, body), patch },
      store: own,
      revalidate: async (changes) => {
        if (!server.net) return null;
        for (const key of server.cols) known.add(key);
        return checkColumns(changes);
      },
      alive: locks ? async () => new Set(alive) : undefined,
      unlock: () => void alive.delete(writer),
      checkDeadline: async () => {
        await tick(pick(6));
        await awake();
        return server.net ? { kind: "found", entry: entry(), duePassed: server.closed === "deadline" } : { kind: "unreachable" };
      },
      debounceMs: NEVER,
      offlineRetryMs: NEVER,
      recheckMs: NEVER,
      now: () => ++clock,
    });
    const inner = saver as unknown as { chain: Promise<void>; unconfirmed(): PendingChanges; lost: { stored: boolean; value: { key: string; text: string } }[] };
    return {
      writer,
      saver,
      inner,
      known,
      screen: (): Cells => Object.fromEntries(saver.getSnapshot().rows.map((r) => [r.id, r.cells])),
      isFrozen: () => frozen !== null,
      /** 탭이 멈춘다. 브라우저가 잠금을 풀 수도 있다(깨어나도 다시 잡지 않는다). */
      freeze: (unlock: boolean) => {
        frozen = new Promise<void>((resolve) => (thaw = resolve));
        if (unlock) alive.delete(writer);
      },
      wake: () => {
        frozen = null;
        thaw();
      },
      /** graceful=false: 보내는 중에 닫는다(보관 쓰기까지만 끝났다) */
      close: async (graceful: boolean) => {
        if (graceful) await saver.settled();
        else await inner.chain;
        dead = true;
        saver.dispose();
        alive.delete(writer);
      },
    };
  };

  const tabs = single ? [open()] : [open(), open(), open()];
  // 보내지 않은 글과, 떼어 내 화면·보관소에 남긴 글
  const unsent = async () => [
    ...tabs.flatMap((tab) => [...texts(tab.inner.unconfirmed().cells), ...tab.inner.lost.filter((l) => !l.stored).map((l) => l.value.text)]),
    ...(await store.listForStudent(S)).flatMap((r) => (r.lost ? [r.lost.text] : texts(r.changes.cells))),
  ];
  const lost = async () => {
    for (const tab of tabs) if (!tab.isFrozen()) await tab.inner.chain;
    const there = new Set<unknown>([...texts(server.rows), ...(await unsent()), ...allowed]);
    const set = [...tabs.flatMap((tab) => tab.inner.lost.map((l) => l.value)), ...(await store.listForStudent(S)).flatMap((r) => (r.lost ? [r.lost] : []))];
    const wrong = set.filter((v) => !server.gone.has(v.key)).map((v) => `멀쩡한 글을 떼어 냄: ${v.key}=${v.text}`);
    if (wrong.length > 0) return wrong;
    return [...written].filter((v) => !there.has(v));
  };

  for (let step = 0; step < 60; step++) {
    const i = pick(tabs.length);
    const tab = tabs[i];
    // 탭 하나: 쓰기·행 추가·삭제·다시 보내기·끊김·새로 고침·답 잃음만 한다.
    // 마감을 빼는 이유: 답을 잃은 뒤 마감에 거부되고 연장되면, 버전이 다른 것만으로 묻는 것이 ADR 0027의 규칙이라 '혼자 쓰면 묻지 않는다'가 성립하지 않는다.
    const action = single ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 16, 17][pick(13)] : pick(22);
    log.push(`${step}:${tab.writer}:${action} net=${server.net} v=${server.version} ${server.status} ${server.closed} srv=${JSON.stringify(server.rows)}`);
    const kept = await store.listForStudent(S); // 화면을 읽고 고치는 사이에는 기다리지 않는다
    const rowIds = Object.keys(tab.screen());
    const rowId = rowIds[pick(Math.max(rowIds.length, 1))];
    if (tab.isFrozen()) {
      if (action === 18) tab.wake();
    } else if (action <= 3 && rowId) {
      const key = [...tab.known][pick(tab.known.size)];
      // 가끔은 전에 있던 글로 되돌린다
      const before = (past[`${rowId}.${key}`] ??= []);
      const value = before.length > 0 && pick(3) === 0 ? before[pick(before.length)] : `글${++count}.`; // 끝 표시: 한 글이 다른 글의 앞부분이 되지 않게
      before.push(value);
      // 누군가 이 값에서 고치기 시작한 글(이나 답을 못 받은 같은 글)이 남아 있으면, 되돌려 쓴 것은 값으로는 가릴 수 없어(안 바뀐 것으로 본다) 덮여도 된다.
      const bases = [...tabs.map((t) => (t.saver as unknown as { base: Cells }).base), ...tabs.flatMap((t) => history((t.saver as unknown as { sent: Sent }).sent)), ...kept.flatMap((r) => history(r.sent ?? {})), ...kept.map((r) => r.base ?? {})];
      const hidden = bases.some((base) => base[rowId]?.[key] === value);
      const seen = tab.screen()[rowId]?.[key];
      log.push(`   write ${rowId}.${key}=${value}`);
      if (tab.saver.edit((p) => setCell(p, rowId, key, value))) {
        allowed.add(seen);
        if (server.status === "draft") {
          written.add(value);
          if (value !== seen && !hidden) allowed.delete(value);
        }
      }
    } else if (action === 4) {
      tab.saver.edit((p) => addRow(p, `n${++count}`));
    } else if (action === 5 && rowId) {
      const seen = Object.values(tab.screen()[rowId] ?? {});
      log.push(`   remove ${rowId}`);
      if (tab.saver.edit((p) => removeRow(p, rowId))) for (const v of seen) allowed.add(v);
    } else if (action <= 7) void tab.saver.retry();
    else if (action === 8) server.net = !server.net;
    else if (action === 9) server.closed = server.closed ? null : pick(2) ? "closed" : "deadline";
    else if ((action === 10 || action === 11) && (!single || server.net)) {
      await tab.close(action === 10);
      tabs[i] = open();
      void tabs[i].saver.retry();
      if (single) await tabs[i].saver.settled(); // 화면은 남은 글을 이어받은 뒤에 입력을 받는다
    } else if ((action === 12 || action === 13) && tab.saver.getSnapshot().choice) {
      const mine = tab.inner.unconfirmed();
      if (action === 12) {
        for (const [id, row] of Object.entries(mine.cells)) for (const key of Object.keys(row)) allowed.add(server.rows[id]?.[key]);
        for (const id of mine.removeRows) for (const v of Object.values(server.rows[id] ?? {})) allowed.add(v);
        void tab.saver.applyMine();
      } else {
        for (const v of texts(mine.cells)) allowed.add(v);
        await tab.saver.discardMine();
      }
    } else if (action === 14 && server.status === "draft" && server.net) {
      for (const v of await unsent()) allowed.add(v); // 제출: 올라가지 않은 글은 올라가지 않는다(화면이 알리고 묻는다)
      server.status = "submitted";
      server.version++;
      tab.saver.setConfirmed(entry());
    } else if (action === 15 && server.status === "submitted") {
      server.status = "draft";
      server.version++;
    } else if (action === 16) await tab.saver.settled();
    else if (action === 17) server.lose = !server.lose;
    else if (action === 18) tab.freeze(pick(2) === 0);
    else if (action === 19 && server.gone.size === 0 && pick(3) === 0) {
      server.gone.add(["x", "y"][pick(2)]);
      server.version++;
    } else if (action === 20) {
      for (const d of tab.saver.getSnapshot().dropped) allowed.add(d.text);
      tab.saver.closeDropped();
    } else if (action === 21 && !server.cols.has("z")) {
      server.cols.add("z");
      server.version++;
    }
    for (let n = pick(12); n > 0; n--) await Promise.resolve();
    const gone = await lost();
    if (gone.length > 0) return [...gone, ...log];
    if (single && tabs[0].saver.getSnapshot().choice) return ["거짓 질문", ...log];
  }
  for (const tab of tabs) tab.wake();
  for (const tab of tabs) await tab.saver.settled();
  if (single && tabs[0].saver.getSnapshot().choice) return ["거짓 질문", ...log];
  const gone = await lost();
  return gone.length > 0 ? [...gone, ...log] : [];
}

describe("임의 순서: 학생이 쓴 글이 서버·보관소·보내지 않은 글 어디에도 없게 되는 일이 없다", () => {
  it.each([
    ["Web Locks 있음", true],
    ["Web Locks 없음", false],
  ])("%s", async (_name, locks) => {
    for (let seed = 0; seed < 12000; seed++) expect(await sequence(seed, locks), `seed ${seed}`).toEqual([]);
  }, 240_000);

  it("탭 하나만 쓰면 묻는 일이 없다", async () => {
    for (let seed = 0; seed < 4000; seed++) expect(await sequence(seed, true, true), `seed ${seed}`).toEqual([]);
  }, 240_000);
});
