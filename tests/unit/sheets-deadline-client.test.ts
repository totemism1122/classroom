import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Autosaver, MESSAGES, type Confirmed, type DeadlineCheck, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell, addRow, removeRow } from "@/modules/sheets/client/changes";
import { toDeadlineCheck, toSendResult, type MyEntriesResult } from "@/modules/sheets/client/http";
import { PENDING_TTL_MS, createMemoryStore } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";
import type { MyEntry } from "@/modules/sheets/entries";

// 마감에 거부된 기기 보관분(ADR 0027 6절): 다시 보내지 않고, 서버가 마감 전이라고 할 때만 보며, 버전이 같으면 자동 전송, 다르면 학생이 고른다.
const S = "student-1";
const C = "course-1";
const T = "template-1";
const entry = (over: Partial<Confirmed> = {}): Confirmed => ({ id: "e1", version: 1, status: "draft", rows: [], ...over });
const row = (a: string) => [{ id: "r1", cells: { a } }];
const found = (e: Confirmed, duePassed = false): DeadlineCheck => ({ kind: "found", entry: e, duePassed });
const rejected: SendResult = { kind: "deadline", message: MESSAGES.deadline };

function setup(first: SendResult[] = [rejected]) {
  const store = createMemoryStore();
  const calls: { version: number; body: unknown }[] = [];
  const results = [...first];
  const transport: SaveTransport = {
    createFirst: async (_t, body) => {
      calls.push({ version: 0, body });
      return results.shift() ?? { kind: "ok", entry: entry({ version: 1 }) };
    },
    patch: async (_id, version, body) => {
      calls.push({ version, body });
      return results.shift() ?? { kind: "ok", entry: entry({ version: version + 1, rows: row("올림") }) };
    },
  };
  let clock = 1_000;
  const server: { value: DeadlineCheck; asked: number } = { value: found(entry(), true), asked: 0 };
  const make = async (confirmed: Confirmed = entry()) => {
    const record = await store.get(S, T);
    return new Autosaver({
      studentId: S,
      courseId: C,
      templateId: T,
      confirmed,
      pending: record?.changes,
      stored: record ?? undefined,
      transport,
      store,
      checkDeadline: async () => {
        server.asked++;
        return server.value;
      },
      now: () => (clock += 1_000),
    });
  };
  return { store, calls, make, server, results };
}

/** 첫 저장기에서 "A"를 쓰고 마감으로 거부되게 한다. */
async function rejectedSaver(t: ReturnType<typeof setup>) {
  const saver = await t.make();
  saver.edit((p) => setCell(p, "r1", "a", "A"));
  await saver.flush();
  await saver.settled();
  return saver;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("마감 거부와 보관", () => {
  it("423 deadline_passed는 deadline, 그 밖의 423은 closed", () => {
    const failure = (code: string) => ({ ok: false as const, status: 423, code, message: "x" });
    expect(toSendResult(failure("deadline_passed") as never).kind).toBe("deadline");
    expect(toSendResult(failure("closed") as never).kind).toBe("closed");
  });

  it("closed 상태에 마감 문구를 보이고 버전·표시를 보관한다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", message: MESSAGES.deadline, unsaved: true, choice: false });
    expect(await t.store.get(S, T)).toMatchObject({ baseVersion: 1, deadlineRejected: true });
  });

  it("마감이 지난 동안은 다시 보내지 않는다(새로 고친 뒤에도). updatedAt도 그대로다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    const before = (await t.store.get(S, T))!.updatedAt;
    await saver.retry();
    await vi.advanceTimersByTimeAsync(60_000);
    const again = await t.make();
    await again.retry();
    await again.settled();
    expect(t.calls).toHaveLength(1);
    expect((await t.store.get(S, T))!.updatedAt).toBe(before);
    expect(again.getSnapshot()).toMatchObject({ state: "closed", message: MESSAGES.deadline });
  });

  it("같은 거부가 반복돼도(시간표 423) 내용이 그대로면 updatedAt을 바꾸지 않는다", async () => {
    const closed: SendResult = { kind: "closed", message: "닫힘" };
    const t = setup([closed, closed, closed]);
    const saver = await rejectedSaver(t);
    const before = (await t.store.get(S, T))!.updatedAt;
    await saver.retry();
    await saver.retry();
    await saver.settled();
    expect(t.calls).toHaveLength(3);
    expect((await t.store.get(S, T))!.updatedAt).toBe(before);
  });

  it("연장 뒤 서버 버전이 같으면 자동으로 보내고 표시를 지운다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(entry());
    await saver.retry();
    await saver.settled();
    expect(t.calls.map((c) => c.version)).toEqual([1, 1]);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(await t.store.get(S, T)).toBeNull();
  });

  it.each([
    ["거부 전에 다른 기기가 저장", false],
    ["거부 뒤에 다른 기기가 저장", true],
  ])("%s한 B는 덮지 않고 학생 선택으로 둔다", async (_name, after) => {
    const t = setup();
    const saver = after ? await rejectedSaver(t) : await (async () => {
      const s = await t.make();
      s.edit((p) => setCell(p, "r1", "a", "A")); // 버전 1 위에 처음 보관. B는 이 뒤에 저장되고 전송은 그다음이다
      await s.flush();
      await s.settled();
      return s;
    })();
    void saver;
    t.server.value = found(entry({ version: 2, rows: row("B") }));
    const reopened = await t.make(entry({ version: 2, rows: row("B") })); // 화면을 다시 열어 최신을 읽어도 baseVersion은 그대로
    await reopened.retry();
    await reopened.settled();
    expect(t.calls).toHaveLength(1);
    expect(reopened.getSnapshot()).toMatchObject({ state: "closed", choice: true, readOnly: true, message: MESSAGES.choice });
    expect((await t.store.get(S, T))!.baseVersion).toBe(1);
  });

  async function heldChoice() {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(entry({ version: 2, rows: row("B") }));
    await saver.retry();
    await saver.settled();
    return { t, saver };
  }

  it("올리기: 최신 버전 위에 내 변경을 얹어 보낸다", async () => {
    const { t, saver } = await heldChoice();
    await saver.applyMine();
    await saver.settled();
    expect(t.calls[1]).toEqual({ version: 2, body: { cells: [{ rowId: "r1", key: "a", value: "A" }] } });
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, readOnly: false });
    expect(await t.store.get(S, T)).toBeNull();
  });

  it("버리기: 보내지 않고 보관분을 지우며 서버 내용을 보인다", async () => {
    const { t, saver } = await heldChoice();
    await saver.discardMine();
    await saver.settled();
    expect(t.calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false, rows: row("B") });
    expect(await t.store.get(S, T)).toBeNull();
  });

  it("자동 전송한 순간 409가 와도 다시 얹지 않고 선택으로 보낸다", async () => {
    const t = setup([rejected, { kind: "conflict", current: entry({ version: 2, rows: row("B") }) }]);
    const saver = await rejectedSaver(t);
    t.server.value = found(entry());
    await saver.retry();
    await saver.settled();
    expect(t.calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ choice: true, state: "closed" });
    expect((await t.store.get(S, T))!.deadlineRejected).toBe(true);
  });

  it("엔트리가 없을 때 보관한 것은 baseVersion 0이고, 그 사이 생긴 엔트리는 선택으로 둔다", async () => {
    const t = setup();
    const saver = await t.make(entry({ id: null, version: 0, status: "empty" }));
    saver.edit((p) => setCell(p, "r1", "a", "A"));
    await saver.flush();
    await saver.settled();
    expect((await t.store.get(S, T))!.baseVersion).toBe(0);
    t.server.value = found(entry({ version: 1 }));
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot().choice).toBe(true);
  });
});

// 개인정보 안내의 "7일 동안 바뀌지 않으면"이 사실인지(이슈 185): 내용이 그대로인 재전송·확인 실패는 기간을 늘리지 않는다.
describe("보관 기간", () => {
  it("전송 실패·마감 확인 실패를 되풀이해도 updatedAt이 그대로다", async () => {
    const t = setup();
    const offline: SendResult = { kind: "offline", message: MESSAGES.offline };
    t.results.splice(0, t.results.length, offline, offline, offline, rejected);
    const saver = await t.make();
    saver.edit((p) => removeRow(addRow(setCell(setCell(p, "r2", "b", "B"), "r1", "a", "A"), "n1"), "r9"));
    await saver.flush();
    await saver.settled();
    const before = (await t.store.get(S, T))!.updatedAt;
    for (let i = 0; i < 3; i++) await saver.retry();
    for (const result of [{ kind: "unreachable" }, { kind: "unauthorized" }, { kind: "missing" }] as const) {
      t.server.value = result;
      await saver.retry();
    }
    await (await t.make()).retry(); // 새로 고친 뒤
    await saver.settled();
    expect(t.calls).toHaveLength(4);
    expect(t.server.asked).toBe(4);
    expect((await t.store.get(S, T))!.updatedAt).toBe(before);
  });
});

// 두 탭이 같은 보관분을 다루면 서버에 이미 같은 글이 있을 수 있다(이슈 224).
describe("보관분이 서버 내용과 같으면 묻지 않는다", () => {
  const same = () => entry({ version: 2, rows: row("A") });

  it("확인에서 버전이 달라도 보관분을 지우고 saved로 둔다(보내지 않는다)", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(same());
    await saver.retry();
    await saver.settled();
    expect(t.calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false, readOnly: false, message: null, entry: { version: 2 } });
    expect(await t.store.get(S, T)).toBeNull();
    saver.edit((p) => setCell(p, "r1", "a", "B"));
    await saver.flush();
    expect(t.calls.at(-1)).toMatchObject({ version: 2 });
  });

  it("확인 뒤 보낸 것이 409여도 current가 같으면 묻지 않는다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(entry());
    t.results.push({ kind: "conflict", current: same() });
    await saver.retry();
    await saver.settled();
    expect(t.calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
    expect(await t.store.get(S, T)).toBeNull();
  });

  it("선택 화면에서 서버가 같은 내용이 된 것을 알면 선택을 거둔다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(entry({ version: 2, rows: row("B") }));
    await saver.retry();
    t.server.value = found(entry({ version: 3, rows: row("A") }));
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
    expect(await t.store.get(S, T)).toBeNull();
  });
});

describe("연장 확인의 결과 세 가지", () => {
  const unreachable: DeadlineCheck = { kind: "unreachable" };

  it("묻지 못하면 offline으로 두고 잠시 뒤 다시 묻는다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = unreachable;
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.unchecked, unsaved: true });
    t.server.value = found(entry());
    await vi.advanceTimersByTimeAsync(15_000);
    await saver.settled();
    expect(t.calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
  });

  it("마감 확인에서 로그인이 끝났으면 저장을 약속하지 않고 되풀이해 묻지 않는다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = { kind: "unauthorized" };
    await saver.retry();
    await vi.advanceTimersByTimeAsync(120_000);
    await saver.settled();
    expect(t.server.asked).toBe(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.loggedOutHeld, unsaved: true });
    expect(MESSAGES.loggedOutHeld).toBe("로그인이 끝났습니다. 다시 로그인하면 마감을 다시 확인합니다. 쓴 내용은 이 기기에 남아 있습니다.");

    // 거부된 글 위에 아직 보내지 않은 글을 더 써도 같은 문구다.
    saver.edit((p) => setCell(p, "r2", "a", "B"));
    expect(saver.getSnapshot().message).toBe(MESSAGES.loggedOutHeld);
    await saver.flush();
    await saver.settled();
    expect(t.calls).toHaveLength(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.loggedOutHeld });
  });

  it.each([
    ["로그인 끊김", { ok: false, status: 401, code: "unauthorized", message: "x" }, MESSAGES.loggedOutHeld],
    ["연결 끊김", { ok: false, status: 0, code: "network", message: "x" }, MESSAGES.unchecked],
  ])("마감 확인 뒤 거부됐던 글을 보내다 %s이면 저장을 약속하지 않는다", async (_name, failure, message) => {
    const t = setup();
    const saver = await rejectedSaver(t);
    saver.edit((p) => setCell(p, "r2", "a", "B"));
    t.server.value = found(entry());
    t.results.push(toSendResult(failure as never));
    await saver.retry();
    await saver.settled();
    expect(t.calls).toHaveLength(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message, unsaved: true });
  });

  it("거부된 적 없는 글의 저장이 401이면 저장 때의 문구 그대로다", async () => {
    const t = setup();
    t.results.splice(0, t.results.length, toSendResult({ ok: false, status: 401, code: "unauthorized", message: "x" } as never));
    const saver = await t.make();
    saver.edit((p) => setCell(p, "r1", "a", "A"));
    await saver.flush();
    expect(saver.getSnapshot()).toMatchObject({ state: "offline", message: MESSAGES.loggedOut });
  });

  it("과제가 목록에 없으면(탭 닫힘·게시 취소·보관) 마감 문구를 유지하고 되풀이해 묻지 않는다. 다시 확인하면 그때 보낸다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = { kind: "missing" };
    await saver.retry();
    await vi.advanceTimersByTimeAsync(120_000);
    await saver.settled();
    expect(t.server.asked).toBe(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", message: MESSAGES.deadline, unsaved: true });
    t.server.value = found(entry());
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved" });
  });

  it("세션의 학생이 바뀌었으면 저장기를 멈추고 보관분은 둔다", async () => {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = { kind: "session_changed" };
    await saver.retry();
    await vi.advanceTimersByTimeAsync(120_000);
    await saver.settled();
    expect(t.server.asked).toBe(1);
    expect(saver.getSnapshot()).toMatchObject({ state: "session_changed", message: MESSAGES.sessionChanged, readOnly: true });
    expect(await t.store.get(S, T)).not.toBeNull();
  });

  async function chosen() {
    const t = setup();
    const saver = await rejectedSaver(t);
    t.server.value = found(entry({ version: 2, rows: row("B") }));
    await saver.retry();
    await saver.settled();
    return { t, saver };
  }

  it.each([unreachable, { kind: "missing" } as const])("선택 화면에서 확인이 실패해도($kind) 올리기·버리기 설명을 유지한다", async (result) => {
    const { t, saver } = await chosen();
    t.server.value = result;
    await saver.retry();
    await vi.advanceTimersByTimeAsync(120_000);
    await saver.settled();
    expect(t.server.asked).toBe(2);
    expect(saver.getSnapshot()).toMatchObject({ state: "closed", choice: true, message: MESSAGES.choice });
  });

  it("선택 화면에서 학생이 바뀐 것을 알면 선택을 거둔다", async () => {
    const { t, saver } = await chosen();
    t.server.value = { kind: "session_changed" };
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "session_changed", choice: false });
  });

  it("선택 화면에서 이미 제출된 것을 알면 선택을 거둔다", async () => {
    const { t, saver } = await chosen();
    t.server.value = found(entry({ version: 3, status: "submitted" }));
    await saver.retry();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", choice: false, message: MESSAGES.submitted, unsaved: false });
    expect(saver.getSnapshot().notice).toContain("보내지 못한 변경 1개를 버렸습니다");
  });

  it("조회 결과를 갈래로 나눈다", () => {
    const mine = { template: { id: T }, duePassed: false, entry: { id: "e1", templateId: T, version: 1, status: "draft", data: { rows: [] }, teacher: {}, notes: [] } } as unknown as MyEntry;
    expect(toDeadlineCheck({ kind: "ok", entries: [mine] }, T)).toMatchObject({ kind: "found", duePassed: false, entry: { id: "e1", version: 1 } });
    expect(toDeadlineCheck({ kind: "ok", entries: [] }, T)).toEqual({ kind: "missing" });
    expect(toDeadlineCheck({ kind: "session_changed" }, T)).toEqual({ kind: "session_changed" });
    expect(toDeadlineCheck({ kind: "error" }, T)).toEqual({ kind: "unreachable" });
    expect(toDeadlineCheck({ kind: "unauthorized" }, T)).toEqual({ kind: "unauthorized" });
  });
});

describe("보관소(IndexedDB)가 없는 기기", () => {
  function bare() {
    const calls: number[] = [];
    const state = { send: rejected as SendResult, check: found(entry(), true) };
    const saver = new Autosaver({
      studentId: S,
      courseId: C,
      templateId: T,
      confirmed: entry(),
      store: null,
      transport: {
        createFirst: async () => state.send,
        patch: async (_id, version) => {
          calls.push(version);
          return state.send;
        },
      },
      checkDeadline: async () => state.check,
    });
    return { saver, calls, state };
  }

  it("서버 내용이 그대로면 선택 화면 없이 보낸다", async () => {
    const { saver, calls, state } = bare();
    saver.edit((p) => setCell(p, "r1", "a", "A"));
    await saver.flush();
    state.check = found(entry());
    state.send = { kind: "ok", entry: entry({ version: 2, rows: row("A") }) };
    await saver.retry();
    expect(calls).toEqual([1, 1]);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false });
  });

  it("버린 뒤의 새 입력은 그대로 보낸다", async () => {
    const { saver, calls, state } = bare();
    saver.edit((p) => setCell(p, "r1", "a", "A"));
    await saver.flush();
    state.check = found(entry({ version: 2, rows: row("B") }));
    await saver.retry();
    expect(saver.getSnapshot().choice).toBe(true);
    await saver.discardMine();
    state.send = { kind: "ok", entry: entry({ version: 3, rows: row("C") }) };
    saver.edit((p) => setCell(p, "r1", "a", "C"));
    await saver.flush();
    await saver.settled();
    expect(calls).toEqual([1, 2]);
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", choice: false, unsaved: false });
  });
});

describe("화면 없는 전송(PendingSync)", () => {
  const mine = (over: { version?: number; duePassed: boolean }): MyEntry =>
    ({ template: { id: T }, duePassed: over.duePassed, entry: { id: "e1", templateId: T, version: over.version ?? 1, status: "draft", data: { rows: [] }, teacher: {}, notes: [] } }) as unknown as MyEntry;

  async function run(found: MyEntry) {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, changes: setCell(emptyChanges(), "r1", "a", "A"), updatedAt: 10 * PENDING_TTL_MS, baseVersion: 1, deadlineRejected: true });
    const patch = vi.fn(async (_id: string, version: number): Promise<SendResult> => ({ kind: "ok", entry: entry({ version: version + 1 }) }));
    const fetched: MyEntriesResult = { kind: "ok", entries: [found] };
    const sync = new PendingSync({ store, transportFor: () => ({ createFirst: vi.fn(), patch }) as unknown as SaveTransport, fetchEntries: async () => fetched, now: () => 10 * PENDING_TTL_MS });
    const outcome = await sync.flushAll(S, C);
    return { store, patch, outcome };
  }

  it("마감이 지나 있으면 보내지 않고 남은 수에 넣는다", async () => {
    const { patch, outcome, store } = await run(mine({ duePassed: true }));
    expect(patch).not.toHaveBeenCalled();
    expect(outcome.remaining).toBe(1);
    expect((await store.get(S, T))!.updatedAt).toBe(10 * PENDING_TTL_MS);
  });

  it("연장됐고 버전이 같으면 보낸다", async () => {
    const { patch, outcome } = await run(mine({ duePassed: false }));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(outcome.remaining).toBe(0);
  });

  it("버전이 다르면 보내지 않고 남긴다", async () => {
    const { patch, outcome } = await run(mine({ duePassed: false, version: 3 }));
    expect(patch).not.toHaveBeenCalled();
    expect(outcome.remaining).toBe(1);
  });
});
