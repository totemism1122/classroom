// 양식이 바뀌어 떼어 낸 글 되찾기(이슈 207, ADR 0022 결정 P의 구체화).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DroppedValues } from "@/components/sheets/dropped-values";
import { Autosaver, type Confirmed, type DroppedValue, type Revalidated, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell, type PendingChanges } from "@/modules/sheets/client/changes";
import { createMemoryStore, PENDING_TTL_MS, type PendingRecord, type PendingStore } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";

const S = "s1";
const C = "c1";
const T = "t1";
const LONG = "긴 글 ".repeat(200);
const entry = (over: Partial<Confirmed> = {}): Confirmed => ({ id: "e1", version: 1, status: "draft", rows: [], ...over });
const invalid: SendResult = { kind: "invalid_cells", message: "x" };
const ok: SendResult = { kind: "ok", entry: entry({ version: 2 }) };

/** "gone"으로 시작하는 열을 떼어 내는 재검사 */
const revalidate = async (changes: PendingChanges): Promise<Revalidated> => {
  const kept = emptyChanges();
  const dropped: DroppedValue[] = [];
  for (const [rowId, row] of Object.entries(changes.cells))
    for (const [key, value] of Object.entries(row)) {
      if (key.startsWith("gone")) dropped.push({ rowId, key, label: key, text: String(value), reason: "열이 없어졌습니다." });
      else kept.cells[rowId] = { ...kept.cells[rowId], [key]: value };
    }
  return { changes: kept, dropped };
};

function make(results: SendResult[], options: { store?: PendingStore | null; revalidate?: typeof revalidate | null } = {}) {
  const store = options.store === undefined ? createMemoryStore() : options.store;
  const send = async () => results.shift() ?? ok;
  const transport: SaveTransport = { createFirst: send, patch: send };
  let clock = 1_000;
  const saver = new Autosaver({
    studentId: S,
    courseId: C,
    templateId: T,
    writer: `w${++writers}`,
    confirmed: entry(),
    transport,
    store,
    checkDeadline: async () => ({ kind: "found", entry: entry(), duePassed: false }),
    revalidate: options.revalidate === null ? undefined : (options.revalidate ?? revalidate),
    now: () => (clock += 1_000),
  });
  return { saver, store: store as PendingStore };
}
let writers = 0;
const lostRows = async (store: PendingStore) => (await store.listForStudent(S)).filter((r) => r.lost);

async function write(saver: Autosaver, key: string, value: string) {
  saver.edit((p) => setCell(p, "r1", key, value));
  await saver.flush();
  await saver.settled();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("떼어 낸 값", () => {
  it("떼어 낸 글은 따로 한 행이 되어, 새 저장기에도 보이고 닫으면 기기에서도 지운다", async () => {
    const first = make([invalid]);
    await write(first.saver, "gone", LONG);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.saver.getSnapshot()).toMatchObject({ lostUnsaved: false, dropped: [{ key: "gone", text: LONG }] });
    expect(await first.store.listForStudent(S)).toMatchObject([{ changes: emptyChanges(), lost: { text: LONG } }]);

    const again = make([], { store: first.store });
    await again.saver.flush();
    expect(again.saver.getSnapshot()).toMatchObject({ unsaved: false, dropped: [{ text: LONG }] });
    const [before] = await lostRows(first.store);
    await write(again.saver, "a", "다음 글"); // 다른 칸을 써도 7일이 새로 시작하지 않는다
    expect(await lostRows(first.store)).toEqual([before]);

    again.saver.closeDropped();
    await again.saver.settled();
    expect(again.saver.getSnapshot().dropped).toEqual([]);
    expect(await first.store.listForStudent(S)).toEqual([]);
    // 닫기 전에 읽어 둔 다른 탭이 더 써도 되살아나지 않고, 다시 읽으면 화면에서도 사라진다
    await write(first.saver, "a", "첫 탭의 글");
    await first.saver.flush();
    expect(first.saver.getSnapshot().dropped).toEqual([]);
    expect(await lostRows(first.store)).toEqual([]);
  });

  it("긴 글 창이 넘긴 글은 바로 기기에 둔다", async () => {
    const { saver, store } = make([]);
    saver.setAside({ rowId: "r1", key: "memo", label: "소감", text: "창의 글", reason: "열이 없어졌습니다." });
    await saver.settled();
    expect(await lostRows(store)).toMatchObject([{ lost: { text: "창의 글" } }]);
  });

  it("다른 탭이 둔 같은 칸의 글과는 긴 것 하나로 합치고, 닫으면 둘 다 되살아나지 않는다", async () => {
    const first = make([]);
    const second = make([], { store: first.store });
    const value = (text: string) => ({ rowId: "r1", key: "memo", label: "소감", text, reason: "열이 없어졌습니다." });
    first.saver.setAside(value("이어 쓴"));
    await first.saver.settled();
    second.saver.setAside(value("이어 쓴 글"));
    await second.saver.settled();
    first.saver.setAside(value("이어"));
    await first.saver.settled();
    expect((await lostRows(first.store)).map((r) => r.lost?.text)).toEqual(["이어 쓴 글"]);
    second.saver.closeDropped();
    await second.saver.settled();
    expect(await lostRows(first.store)).toEqual([]);
  });

  it("기기에 두지 못하면 알린다", async () => {
    const broken: PendingStore = { ...createMemoryStore(), transact: async () => Promise.reject(new Error("blocked")) };
    for (const store of [broken, null]) {
      const { saver } = make([], { store });
      saver.setAside({ rowId: "r1", key: "memo", label: "소감", text: "글", reason: "열이 없어졌습니다." });
      await saver.settled();
      expect(saver.getSnapshot()).toMatchObject({ lostUnsaved: true, dropped: [{ text: "글" }] });
    }
  });

  const held = (over: Partial<PendingRecord> = {}) => ({ studentId: S, courseId: C, templateId: T, writer: "dead", changes: setCell(emptyChanges(), "r1", "gone", "마감 글"), baseVersion: 1, deadlineRejected: true, updatedAt: 1, ...over });
  const passed = async () => ({ kind: "found" as const, entry: entry(), duePassed: true });

  it("마감에 거부된 글은 보내지 않으므로 양식을 다시 읽어 맞지 않는 것을 떼어 내고 마감 표시를 지운다", async () => {
    const store = createMemoryStore();
    await store.put(held());
    const { saver } = make([], { store });
    await saver.flush();
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false, dropped: [{ text: "마감 글" }] });
    expect(await store.listForStudent(S)).toMatchObject([{ lost: { text: "마감 글" } }]);
  });

  it("다시 읽은 양식에 맞거나 읽지 못하면 떼지 않고 둔다", async () => {
    for (const read of [async (changes: PendingChanges) => ({ changes, dropped: [] }), async () => null]) {
      const store = createMemoryStore();
      await store.put(held());
      const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "me", confirmed: entry(), transport: {} as SaveTransport, store, revalidate: read, checkDeadline: passed, recheckMs: 1e9 });
      await saver.flush();
      await saver.settled();
      expect(saver.getSnapshot()).toMatchObject({ state: "closed", dropped: [] });
      expect(await store.listForStudent(S)).toMatchObject([{ changes: { cells: { r1: { gone: "마감 글" } } } }]);
      saver.dispose();
    }
  });

  it("마감에 거부되지 않은 글은 미리 검사하지 않고 보낸다(낡은 양식의 탭이 이어받아도 떼지 않는다)", async () => {
    const store = createMemoryStore();
    await store.put(held({ deadlineRejected: false }));
    const read = vi.fn(revalidate);
    const { saver } = make([ok], { store, revalidate: read });
    await saver.flush();
    await saver.settled();
    expect(read).not.toHaveBeenCalled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", dropped: [] });
  });

  it("화면 없는 전송이 도는 중에 화면이 붙어도, 끝난 뒤 한 번 더 검사한다", async () => {
    const store = createMemoryStore();
    await store.put(held());
    let answer = () => {};
    const saver = new Autosaver({ studentId: S, courseId: C, templateId: T, writer: "me", confirmed: entry(), transport: {} as SaveTransport, store, checkDeadline: () => new Promise((resolve) => (answer = () => resolve({ kind: "found", entry: entry(), duePassed: true }))), recheckMs: 1e9 });
    const headless = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    answer(); // 이어받기 전 읽기
    await vi.advanceTimersByTimeAsync(0);
    saver.attach({ revalidate });
    answer(); // 마감 확인
    await headless;
    await vi.advanceTimersByTimeAsync(0);
    await saver.settled();
    expect(saver.getSnapshot().dropped).toMatchObject([{ text: "마감 글" }]);
  });

  it("여러 번 떼어 낸 값은 모두 남고, 같은 칸을 이어 쓴 것은 긴 것 하나로 둔다", async () => {
    const { saver } = make([invalid, invalid, invalid]);
    await write(saver, "gone1", "하나");
    await write(saver, "gone2", "둘");
    await write(saver, "gone1", "하나 더");
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["둘", "하나 더"]);
    saver.setAside({ rowId: "r1", key: "gone1", label: "소감", text: "전혀 다른 글", reason: "열이 없어졌습니다." });
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["둘", "하나 더", "전혀 다른 글"]);
  });

  it("지워질 날짜의 근거는 가장 먼저 떼어 낸 시각이다", () => {
    const { saver } = make([]);
    expect(saver.getSnapshot().lostSince).toBeUndefined();
    saver.setAside({ rowId: "r1", key: "a", label: "소감", text: "먼저", reason: "열이 없어졌습니다." });
    const first = saver.getSnapshot().lostSince;
    expect(first).toEqual(expect.any(Number));
    saver.setAside({ rowId: "r1", key: "b", label: "소감", text: "나중", reason: "열이 없어졌습니다." });
    expect(saver.getSnapshot().lostSince).toBe(first);
  });

  it("없어진 열은 키만 남아도 먼저 알던 이름을 잇는다", () => {
    const { saver } = make([]);
    saver.setAside({ rowId: "r1", key: "gone", label: "소감", text: "글", reason: "열이 없어졌습니다." });
    saver.setAside({ rowId: "r1", key: "gone", label: "1번째 행 없어진 열", text: "글 더", reason: "열이 없어졌습니다." });
    expect(saver.getSnapshot().dropped).toMatchObject([{ label: "소감", text: "글 더" }]);
  });

  it("다시 읽는 동안 없어진 열에 더 써도 멈추지 않고 떼어 낸 뒤 나머지를 보낸다", async () => {
    let release = () => {};
    let held = false;
    const slow = async (changes: PendingChanges) => {
      if (!held) {
        held = true;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return revalidate(changes);
    };
    const { saver } = make([invalid, invalid], { revalidate: slow });
    saver.edit((p) => setCell(setCell(p, "r1", "a", "남는 글"), "r1", "gone1", "하나"));
    const done = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    saver.edit((p) => setCell(p, "r1", "gone2", "둘"));
    release();
    await done;
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["하나", "둘"]);
  });

  it("제출된 것을 알아도 떼어 낸 값은 남는다", async () => {
    const { saver } = make([invalid]);
    await write(saver, "gone", "글");
    saver.setConfirmed(entry({ version: 3, status: "submitted" }));
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", dropped: [{ text: "글" }] });
  });

  it("화면 없는 전송이 만든 저장기도 화면이 재검사를 붙이면 풀린다", async () => {
    const { saver } = make([invalid, invalid], { revalidate: null });
    await write(saver, "gone", "글");
    expect(saver.getSnapshot().state).toBe("rejected");
    saver.attach({ revalidate });
    await saver.flush();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", dropped: [{ text: "글" }] });
  });
});

describe("화면 없는 전송과 떼어 낸 글", () => {
  it("기기에 두지 못한 떼어 낸 글이 있으면 알린다", async () => {
    const store: PendingStore = { ...createMemoryStore(), transact: async () => Promise.reject(new Error("blocked")) };
    const sync = new PendingSync({ store, transportFor: () => ({}) as SaveTransport, fetchEntries: async () => ({ kind: "ok" as const, entries: [] }) });
    const held = sync.acquire(S, T, (owner) => new Autosaver({ ...owner, studentId: S, courseId: C, templateId: T, confirmed: entry(), transport: {} as SaveTransport, store }));
    held.saver.setAside({ rowId: "r1", key: "memo", label: "소감", text: "글", reason: "열이 없어졌습니다." });
    expect(await sync.flushAll(S, C)).toMatchObject({ lostUnsaved: true });
    held.release();
  });

  it("못 보낸 것으로 세지 않고 따로 세며, 서버에 묻지 않고, 제출된 기록이어도 남긴다", async () => {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, writer: "lost.1", changes: emptyChanges(), lost: { rowId: "r1", key: "gone", label: "소감", text: "글", reason: "열이 없어졌습니다." }, updatedAt: 10 * PENDING_TTL_MS });
    const fetchEntries = vi.fn(async () => ({ kind: "ok" as const, entries: [] }));
    const sync = new PendingSync({ store, transportFor: () => ({}) as SaveTransport, fetchEntries, now: () => 10 * PENDING_TTL_MS });
    expect(await sync.flushAll(S, C)).toMatchObject({ remaining: 0, lost: 1, lostUnsaved: false });
    expect(fetchEntries).not.toHaveBeenCalled();
    const { saver } = make([], { store });
    saver.setConfirmed(entry({ status: "submitted" }));
    await saver.flush();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", dropped: [{ text: "글" }] });
    expect(await lostRows(store)).toHaveLength(1);
  });
});

describe("떼어 낸 값 안내", () => {
  it("기기에 두지 못했으면 그 사실을 말한다", () => {
    const html = renderToStaticMarkup(createElement(DroppedValues, { values: [{ rowId: "r1", key: "memo", label: "소감", text: "글", reason: "열이 없어졌습니다." }], unsaved: true, onClose: () => {} }));
    expect(html).toContain("이 기기에도 저장되지 않았습니다");
  });

  it("전문을 읽기 전용 상자에 보이고 복사·닫기가 있다", () => {
    const html = renderToStaticMarkup(createElement(DroppedValues, { values: [{ rowId: "r1", key: "memo", label: "소감", text: LONG, reason: "열이 없어졌습니다." }], since: Date.parse("2026-12-28T15:30:00Z"), onClose: () => {} }));
    expect(html).toContain("1월 5일부터 지워질 수 있습니다. 지금 복사하세요.");
    expect(html).not.toContain("7일");
    expect(html).toContain(`${LONG}</textarea>`);
    expect(html).toContain("readOnly");
    expect(html).toContain("복사");
    expect(html).toContain("닫기");
  });
});
